import { diasEntre, type DataISO } from "../datas";
import { normalizar } from "./texto";

export type Movimento = { id: string; contaId: string; data: DataISO; valor: number };

/** "PIX ENVIADO", "PIX RECEBIDO", "TED"…: o banco não disse para quem foi. */
export function ehPixSemNome(contraparte: string | null): boolean {
  if (contraparte === null) return false;
  const t = normalizar(contraparte);
  return t === "" || /^(PIX|TED|DOC|TRANSF\w*)( (ENVIAD[OA]|RECEBID[OA]))?$/.test(t);
}

/**
 * Função pura. `soltas`: transferências próprias ainda sem o outro lado.
 * `semNome`: Pix sem nome ainda sem categoria (candidatos a outro lado).
 * Primeiro casa transferência com transferência; o que sobrar tenta casar com um Pix sem nome.
 * Sempre: valores opostos, contas diferentes, até 3 dias, o mais próximo primeiro.
 */
export function casarTransferencias(
  soltas: Movimento[],
  semNome: Movimento[],
): { pares: [string, string][]; viraramTransferencia: string[] } {
  const usadas = new Set<string>();
  const pares: [string, string][] = [];
  const viraramTransferencia: string[] = [];

  const melhor = (alvo: Movimento, candidatos: Movimento[]) =>
    candidatos
      .filter((c) => !usadas.has(c.id) && c.contaId !== alvo.contaId && c.valor === -alvo.valor && diasEntre(c.data, alvo.data) <= 3)
      .sort((a, b) => diasEntre(a.data, alvo.data) - diasEntre(b.data, alvo.data))[0];

  const entradas = soltas.filter((t) => t.valor > 0);
  for (const saida of soltas.filter((t) => t.valor < 0).sort((a, b) => a.data.localeCompare(b.data))) {
    const par = melhor(saida, entradas);
    if (!par) continue;
    usadas.add(saida.id).add(par.id);
    pares.push([saida.id, par.id]);
  }

  for (const t of soltas.filter((t) => !usadas.has(t.id)).sort((a, b) => a.data.localeCompare(b.data))) {
    const par = melhor(t, semNome);
    if (!par) continue;
    usadas.add(t.id).add(par.id);
    pares.push([t.id, par.id]);
    viraramTransferencia.push(par.id);
  }
  return { pares, viraramTransferencia };
}
