import "server-only";
import { and, eq, gte, inArray, isNull, lt, lte, sql } from "drizzle-orm";
import { db } from "@/db";
import { categorias, contas, importacoes, pessoas, regras, transacoes, type Conta } from "@/db/schema";
import { acharLancadoAMao } from "./casar-manual";
import { classificarMovimento, contraparteDe } from "./classificar";
import type { ExtratoLido } from "./extrato";
import { parearTransferencias } from "./parear";
import { reclassificarPendentes } from "./reclassificar";
import { ordenarRegras } from "./regras";
import { somarDias } from "../datas";
import { compacto, limparControle } from "./texto";

export type ResumoExtrato = {
  importacaoId: string;
  banco: ExtratoLido["banco"];
  periodo: ExtratoLido["periodo"];
  movimentos: number;
  novas: number;
  duplicadas: number;
  /** Linhas lidas antes por OCR no mesmo período, trocadas pelas do PDF com texto. */
  substituidasOcr: number;
  /** Lançamentos digitados à mão antes do extrato chegar, reconhecidos (não duplicados). */
  jaLancadas: number;
  transferenciasProprias: number;
  /** Pendentes de importações anteriores que viraram transferência com os nomes aprendidos agora. */
  reclassificadas: number;
  /** Linhas lidas por OCR cujo valor não fechou com o saldo (vão para Revisar). */
  suspeitos: number;
  /** Lançamentos de conta caixinha (fora dos totais). */
  naCaixinha: number;
  pareadas: number;
  categorizadas: number;
  paraRevisar: number;
  diasQueNaoBatem: ExtratoLido["diasQueNaoBatem"];
  /** O extrato traz saldos diários suficientes para conferir? (OFX e Conta Global não trazem.) */
  saldoConferivel: boolean;
  saldoInicialAjustado: number | null;
};

export async function gravarExtrato(params: {
  conta: Conta;
  extrato: ExtratoLido & { suspeitos?: number[]; substituiOcr?: boolean };
  arquivoNome: string;
  usuarioId: string;
}): Promise<ResumoExtrato> {
  const { conta, extrato } = params;

  // O titular do extrato é um nome do dono da conta: aprende para reconhecer Pix entre contas.
  const listaPessoas = await db.select().from(pessoas);
  const dono = listaPessoas.find((p) => p.id === conta.pessoaId);
  if (dono && !dono.compartilhada && extrato.titular) {
    const conhecido = dono.nomesNoBanco.some((n) => n.toUpperCase() === extrato.titular!.toUpperCase());
    if (!conhecido) {
      dono.nomesNoBanco = [...dono.nomesNoBanco, extrato.titular];
      await db.update(pessoas).set({ nomesNoBanco: dono.nomesNoBanco }).where(eq(pessoas.id, dono.id));
    }
  }
  const nomesProprios = listaPessoas.flatMap((p) => p.nomesNoBanco);
  const regrasOrdenadas = ordenarRegras(await db.select().from(regras));
  const categoriasFixas = await db.select().from(categorias).where(sql`${categorias.paiId} is null`);
  const idDaCategoria = (nome: string, tipo: "receita" | "despesa" | "transferencia") =>
    categoriasFixas.find((c) => c.nome === nome && c.tipo === tipo)?.id ?? null;

  const resumo: ResumoExtrato = {
    importacaoId: "",
    banco: extrato.banco,
    periodo: extrato.periodo,
    movimentos: extrato.movimentos.length,
    novas: 0,
    duplicadas: 0,
    substituidasOcr: 0,
    jaLancadas: 0,
    transferenciasProprias: 0,
    naCaixinha: 0,
    reclassificadas: 0,
    suspeitos: 0,
    pareadas: 0,
    categorizadas: 0,
    paraRevisar: 0,
    diasQueNaoBatem: extrato.diasQueNaoBatem,
    saldoConferivel: extrato.saldosDoDia.length >= 2,
    saldoInicialAjustado: null,
  };
  const usoDeRegras = new Map<string, number>();

  await db.transaction(async (tx) => {
    const [importacao] = await tx
      .insert(importacoes)
      .values({
        contaId: conta.id,
        formato: `extrato-${extrato.banco}-pdf`,
        arquivoNome: params.arquivoNome,
        referencia: extrato.periodo?.fim ?? null,
        totalLinhas: extrato.movimentos.length,
        criadoPorId: params.usuarioId,
      })
      .returning({ id: importacoes.id });
    resumo.importacaoId = importacao.id;

    // Conta nova (sem lançamentos antes do extrato): o saldo inicial vem do próprio extrato.
    if (extrato.saldoInicialCentavos !== null && extrato.periodo && conta.saldoInicialCentavos === 0) {
      const anterior = await tx.query.transacoes.findFirst({
        where: and(eq(transacoes.contaId, conta.id), lt(transacoes.data, extrato.periodo.inicio)),
        columns: { id: true },
      });
      if (!anterior && extrato.saldoInicialCentavos !== 0) {
        await tx.update(contas).set({ saldoInicialCentavos: extrato.saldoInicialCentavos }).where(eq(contas.id, conta.id));
        resumo.saldoInicialAjustado = extrato.saldoInicialCentavos;
      }
    }

    // PDF com texto da XP é exato: apaga o que o OCR tinha lido no mesmo período.
    if (extrato.substituiOcr && extrato.periodo) {
      const antigas = await tx
        .select({ id: transacoes.id, transferenciaId: transacoes.transferenciaId })
        .from(transacoes)
        .where(
          and(
            eq(transacoes.contaId, conta.id),
            sql`${transacoes.chaveImportacao} like 'id|xp-ocr|%'`,
            gte(transacoes.data, extrato.periodo.inicio),
            lte(transacoes.data, extrato.periodo.fim),
          ),
        );
      if (antigas.length > 0) {
        // O outro lado das transferências volta a ficar solto, para ser ligado às linhas novas.
        const pares = antigas.flatMap((a) => (a.transferenciaId ? [a.transferenciaId] : []));
        if (pares.length > 0) {
          await tx.update(transacoes).set({ transferenciaId: null }).where(inArray(transacoes.transferenciaId, pares));
        }
        await tx.delete(transacoes).where(inArray(transacoes.id, antigas.map((a) => a.id)));
        resumo.substituidasOcr = antigas.length;
      }
    }

    // Lançados à mão nesta conta, ainda sem par no banco (ex.: Pix registrado pelo print do app).
    const manuais = extrato.periodo
      ? await tx
          .select({ id: transacoes.id, data: transacoes.data, valorCentavos: transacoes.valorCentavos })
          .from(transacoes)
          .where(
            and(
              eq(transacoes.contaId, conta.id),
              eq(transacoes.origem, "manual"),
              isNull(transacoes.chaveImportacao),
              eq(transacoes.status, "realizada"),
              gte(transacoes.data, somarDias(extrato.periodo.inicio, -3)),
              lte(transacoes.data, somarDias(extrato.periodo.fim, 3)),
            ),
          )
      : [];
    const adotados = new Set<string>();

    const ocorrencias = new Map<string, number>();
    const suspeitos = new Set(extrato.suspeitos ?? []);
    for (const [indice, original] of extrato.movimentos.entries()) {
      // Nenhum caractere de controle chega ao banco de dados (ele recusa byte nulo).
      const m = { ...original, lancamento: limparControle(original.lancamento), descricao: limparControle(original.descricao) };
      // Com identificador do banco (OFX/CSV Nubank), ele é a chave; senão, data+texto+valor+ordem.
      const base = m.idBanco
        ? `id|${m.idBanco}`
        : `e|${m.data}|${compacto(m.lancamento)}|${compacto(m.descricao)}|${m.valorCentavos}`;
      const ordem = (ocorrencias.get(base) ?? 0) + 1;
      ocorrencias.set(base, ordem);
      const chave = m.idBanco ? base : `${base}|${ordem}`;

      const existente = await tx.query.transacoes.findFirst({
        where: and(eq(transacoes.contaId, conta.id), eq(transacoes.chaveImportacao, chave)),
        columns: { id: true },
      });
      if (existente) {
        resumo.duplicadas++;
        continue;
      }

      const manual = acharLancadoAMao(manuais, m, adotados);
      if (manual) {
        adotados.add(manual.id);
        await tx
          .update(transacoes)
          .set({
            data: m.data,
            dataCaixa: m.data,
            descricaoOriginal: `${m.lancamento} ${m.descricao}`.trim(),
            contraparte: contraparteDe(m),
            importacaoId: importacao.id,
            chaveImportacao: chave,
            atualizadoEm: new Date(),
          })
          .where(eq(transacoes.id, manual.id));
        resumo.jaLancadas++;
        continue;
      }

      const c = classificarMovimento(m, { nomesProprios, regrasOrdenadas });
      let categoriaId = c.categoriaNome ? idDaCategoria(c.categoriaNome, c.tipo) : (c.regra?.categoriaId ?? null);
      let precisaRevisao = c.precisaRevisao;
      // Regra de despesa não vale para dinheiro que entrou (e vice-versa).
      if (categoriaId && c.regra && !c.categoriaNome) {
        const cat = await tx.query.categorias.findFirst({ where: eq(categorias.id, categoriaId), columns: { tipo: true } });
        if (cat?.tipo !== c.tipo) {
          categoriaId = null;
          precisaRevisao = true;
        } else {
          usoDeRegras.set(c.regra.id, (usoDeRegras.get(c.regra.id) ?? 0) + 1);
        }
      }
      // Caixinha de terceiros não pede revisão: não entra nos totais do casal.
      if (conta.foraDosTotais) precisaRevisao = false;
      // Valor lido por OCR que não fechou com o saldo: sempre pede conferência.
      const suspeito = suspeitos.has(indice);
      if (suspeito) {
        precisaRevisao = true;
        resumo.suspeitos++;
      }

      await tx.insert(transacoes).values({
        contaId: conta.id,
        tipo: c.tipo,
        data: m.data,
        dataCaixa: m.data,
        descricao: c.descricao,
        descricaoOriginal: `${m.lancamento} ${m.descricao}`.trim(),
        contraparte: contraparteDe(m),
        valorCentavos: m.valorCentavos,
        categoriaId,
        pessoaId: conta.pessoaId,
        status: "realizada",
        origem: "importacao",
        precisaRevisao,
        observacao: suspeito ? (m.observacao ?? "Lido por OCR: o valor não fechou com o saldo do extrato. Confira no PDF.") : (m.observacao ?? null),
        importacaoId: importacao.id,
        chaveImportacao: chave,
        criadoPorId: params.usuarioId,
      });

      resumo.novas++;
      if (c.tipo === "transferencia") resumo.transferenciasProprias++;
      else if (conta.foraDosTotais) resumo.naCaixinha++;
      else if (precisaRevisao) resumo.paraRevisar++;
      else resumo.categorizadas++;
    }

    for (const [id, vezes] of usoDeRegras) {
      await tx.update(regras).set({ vezesUsada: sql`${regras.vezesUsada} + ${vezes}` }).where(eq(regras.id, id));
    }

    resumo.pareadas = await parearTransferencias(tx);
    // Nome aprendido neste extrato pode resolver pendentes de extratos importados antes.
    resumo.reclassificadas = await reclassificarPendentes(tx);

    await tx
      .update(importacoes)
      .set({ novas: resumo.novas, duplicadas: resumo.duplicadas, paraRevisar: resumo.paraRevisar })
      .where(eq(importacoes.id, importacao.id));
  });

  return resumo;
}
