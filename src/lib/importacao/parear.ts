import "server-only";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { categorias, transacoes } from "@/db/schema";
import type { db } from "@/db";
import { casarTransferencias, ehPixSemNome } from "./parear-puro";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Liga os dois lados de transferências importadas de arquivos diferentes:
 * uma saída numa conta e uma entrada do mesmo valor em OUTRA conta, até 3 dias de diferença
 * (Pix entre contas próprias, pagamento de fatura no extrato e no cartão, aporte na corretora).
 * Os dois lados passam a compartilhar o mesmo transferenciaId.
 *
 * Depois, um Pix SEM NOME no extrato (o Itaú às vezes imprime só "PIX ENVIADO") que casa com uma
 * transferência própria sem par em outra conta vira transferência também: o outro banco já disse
 * que o dinheiro foi de vocês para vocês.
 */
export async function parearTransferencias(tx: Tx): Promise<number> {
  const soltas = await tx
    .select({ id: transacoes.id, contaId: transacoes.contaId, data: transacoes.data, valor: transacoes.valorCentavos })
    .from(transacoes)
    .where(and(eq(transacoes.tipo, "transferencia"), isNull(transacoes.transferenciaId)));

  const pendentes = await tx
    .select({
      id: transacoes.id,
      contaId: transacoes.contaId,
      data: transacoes.data,
      valor: transacoes.valorCentavos,
      contraparte: transacoes.contraparte,
      descricaoOriginal: transacoes.descricaoOriginal,
    })
    .from(transacoes)
    .where(
      and(
        inArray(transacoes.tipo, ["despesa", "receita"]),
        eq(transacoes.precisaRevisao, true),
        eq(transacoes.status, "realizada"),
        isNull(transacoes.transferenciaId),
        sql`(${transacoes.contraparte} is not null or ${transacoes.descricaoOriginal} = 'Lançamento não lido')`,
      ),
    );
  // Pix sem nome, ou linha que o OCR pulou (valor deduzido do saldo): o outro banco diz o que foi.
  const semNome = pendentes.filter((p) => ehPixSemNome(p.contraparte) || p.descricaoOriginal === "Lançamento não lido");

  const { pares, viraramTransferencia } = casarTransferencias(soltas, semNome);
  if (viraramTransferencia.length > 0) {
    const cat = await tx.query.categorias.findFirst({
      where: and(eq(categorias.nome, "Transferência entre contas"), eq(categorias.tipo, "transferencia"), isNull(categorias.paiId)),
      columns: { id: true },
    });
    await tx
      .update(transacoes)
      .set({
        tipo: "transferencia",
        categoriaId: cat?.id ?? null,
        precisaRevisao: false,
        descricao: sql`case when ${transacoes.valorCentavos} < 0 then 'Pix enviado para outra conta de vocês' else 'Pix recebido de outra conta de vocês' end`,
        atualizadoEm: new Date(),
      })
      .where(inArray(transacoes.id, viraramTransferencia));
  }
  for (const [a, b] of pares) {
    await tx
      .update(transacoes)
      .set({ transferenciaId: crypto.randomUUID(), atualizadoEm: new Date() })
      .where(inArray(transacoes.id, [a, b]));
  }
  return pares.length;
}
