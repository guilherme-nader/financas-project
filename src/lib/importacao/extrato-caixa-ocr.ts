import { ehDataValida, type DataISO } from "../datas";
import { conferirSaldos, type ExtratoLido, type MovimentoExtrato } from "./extrato";
import { ErroDeFormato } from "./fatura-xp-csv";

/**
 * "Extrato por período" da Caixa: PDF em imagem (um mês por arquivo), lido por OCR no navegador.
 *
 *   "Conta  1234 / 3701.000000000000-0"
 *   "Período dos lançamentos  01/01/2026 até 31/01/2026"
 *   "SALDO ANTERIOR  R$ 0,00 C"
 *   "30/01/2026 - 17:15:45  301715  PIX ENVIADO  Fulano de Tal  ***.123.456***  2.415,00 D  3.621,17 C"
 *   "30/01/2026 - 00:00:00  000000  SALDO DIA  0,00 C  3.621,17 C"
 *
 * Do mais novo para o mais antigo; C = crédito, D = débito (o OCR às vezes lê o "C" como "€").
 * Valores lidos só pelos dígitos (sempre 2 casas). A coluna de saldo confere cada linha; o que não
 * fecha vai para Revisar como suspeito.
 */

export type ExtratoCaixa = ExtratoLido & { suspeitos: number[]; ilegiveis: string[] };

// Data e hora, nº do documento (o OCR troca 0 por O/D: "DOOOG0"), histórico/favorecido, valor e saldo.
const DINHEIRO = String.raw`[\dDO][\d.,/]*[.,/]\/?\d{2}`;
const LINHA = new RegExp(
  String.raw`^(\d{2})\/(\d{2})\/(\d{4})\s*-\s*(\d{2}:\d{2}:\d{2})\s+(\S{5,8})\s+(.+?)\s+(${DINHEIRO})\s*([CD])?\s+(${DINHEIRO})\s*([CD])?\s*$`,
);

function normalizar(l: string): string {
  return l
    .replace(/[|—–]/g, " ")
    .replace(/€\s*C/g, "C")
    .replace(/€/g, "C")
    .replace(/(\d)([CD])\b/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
}

/** Valor pelos dígitos (sempre 2 casas); "D,00"/"O,00" é zero lido errado. */
const digitos = (t: string) => Number(t.replace(/[DO]/g, "0").replace(/\D/g, ""));

export function ehExtratoCaixa(linhas: string[]): boolean {
  const texto = linhas.join("\n");
  return /Extrato por per[ií]odo/i.test(texto) && /SALDO (DIA|ANTERIOR)/i.test(texto) && /Per[ií]odo dos lan[cç]amentos/i.test(texto);
}

/** "PIX ENVIADO Fulano de Tal ***.123.456***" -> lançamento "PIX ENVIADO", descrição "Fulano de Tal". */
export function separarHistoricoCaixa(meio: string): { lancamento: string; descricao: string } {
  // CPF/CNPJ mascarado ("***.123.456***", que o OCR suja: "BO3,456***", "t*"): sai todo pedaço com asterisco.
  const semDoc = meio
    .split(/\s+/)
    .filter((p) => !p.includes("*"))
    .join(" ")
    .trim();
  // Histórico em MAIÚSCULAS; o favorecido começa na primeira palavra com minúscula.
  const m = /^([A-ZÀ-Ý0-9 .]+?)(?:\s+([A-ZÀ-Ý][a-zà-ÿ].*))?$/.exec(semDoc);
  if (!m) return { lancamento: semDoc, descricao: "" };
  return { lancamento: m[1].trim(), descricao: (m[2] ?? "").trim() };
}

export function lerExtratoCaixaOcr(linhasOcr: string[]): ExtratoCaixa {
  if (!ehExtratoCaixa(linhasOcr)) throw new ErroDeFormato("Não parece um extrato por período da Caixa.");
  const texto = linhasOcr.map(normalizar);
  const achar = (re: RegExp) => texto.map((l) => re.exec(l)).find(Boolean) ?? null;

  const conta = achar(/^Conta\s+([\d./ -]+\d)/i)?.[1]?.replace(/\s+/g, " ") ?? null;
  const titular = achar(/^Cliente\s+(.+)$/i)?.[1]?.trim() ?? null;
  const per = achar(/(\d{2})\/(\d{2})\/(\d{4})\s*at[ée]\s*(\d{2})\/(\d{2})\/(\d{4})/i);
  const iso = (d: string, m: string, a: string) => `${a}-${m}-${d}`;
  const periodo = per ? { inicio: iso(per[1], per[2], per[3]), fim: iso(per[4], per[5], per[6]) } : null;
  const anterior = achar(/SALDO ANTERIOR\s+R?\$?\s*([\d.,]+,\d{2})\s*([CD])?/i);
  const saldoAnterior = anterior ? (anterior[2] === "D" ? -1 : 1) * digitos(anterior[1]) : null;

  type Lida = { data: DataISO; hora: string; doc: string; meio: string; valor: number; saldo: number; diario: boolean };
  const lidas: Lida[] = [];
  const ilegiveis: string[] = [];
  for (const l of texto) {
    if (!/^\d{2}\/\d{2}\/\d{4}/.test(l)) continue;
    const m = LINHA.exec(l);
    const data = m ? iso(m[1], m[2], m[3]) : null;
    if (!m || !data || !ehDataValida(data)) {
      ilegiveis.push(l);
      continue;
    }
    lidas.push({
      data,
      hora: m[4],
      doc: m[5],
      meio: m[6],
      valor: (m[8] === "D" ? -1 : 1) * digitos(m[7]),
      // Sem a letra (OCR perdeu): crédito, o caso comum.
      saldo: (m[10] === "D" ? -1 : 1) * digitos(m[9]),
      diario: /^SALDO DIA\b/i.test(m[6]),
    });
  }
  if (lidas.length === 0 && !periodo) throw new ErroDeFormato("Não consegui ler lançamentos neste extrato da Caixa.");

  // Cronológico (data e hora); "SALDO DIA" (00:00:00) é o saldo no fim do dia.
  // O extrato lista do mais novo para o mais antigo; inverte antes de ordenar para que lançamentos com
  // o MESMO horário (vários créditos de FGTS às 02:36:08) fiquem na ordem em que aconteceram.
  lidas.reverse();
  lidas.sort((a, b) => `${a.data} ${a.diario ? "99" : a.hora}`.localeCompare(`${b.data} ${b.diario ? "99" : b.hora}`));

  // Conferência dia a dia, começando do saldo do fim do dia anterior (linha "SALDO DIA"):
  // - saldo da linha lido errado, mas valor certo (a linha seguinte fecha): corrige o saldo;
  // - valor com dígito errado (tamanho parecido): corrige pelo saldo;
  // - linha que o OCR pulou: cria o lançamento faltante com o valor deduzido do saldo (vai para Revisar).
  type Saida = Lida & { suspeito: boolean; faltante: boolean };
  const saida: Saida[] = [];
  const dias = [...new Set(lidas.map((l) => l.data))];
  let fimAnterior = saldoAnterior;
  for (const dia of dias) {
    const movs = lidas.filter((l) => l.data === dia && !l.diario);
    const diario = lidas.filter((l) => l.data === dia && l.diario).at(-1) ?? null;
    let saldo = fimAnterior ?? (movs[0] ? movs[0].saldo - movs[0].valor : null);
    movs.forEach((l, k) => {
      if (saldo === null || saldo + l.valor === l.saldo) {
        saida.push({ ...l, suspeito: false, faltante: false });
        saldo = l.saldo;
        return;
      }
      const depois = movs[k + 1];
      const fechaDepois = depois ? saldo + l.valor + depois.valor === depois.saldo : diario ? saldo + l.valor === diario.saldo : false;
      const recalculado = l.saldo - saldo;
      const tamanhoParecido =
        Math.sign(recalculado) === Math.sign(l.valor) && Math.abs(String(Math.abs(recalculado)).length - String(Math.abs(l.valor)).length) <= 1;
      if (fechaDepois) {
        saida.push({ ...l, saldo: saldo + l.valor, suspeito: false, faltante: false });
      } else if (tamanhoParecido) {
        saida.push({ ...l, valor: recalculado, suspeito: false, faltante: false });
      } else {
        const antes = l.saldo - l.valor;
        saida.push({ ...l, hora: l.hora, doc: "faltante", meio: "", valor: antes - saldo, saldo: antes, suspeito: true, faltante: true });
        saida.push({ ...l, suspeito: false, faltante: false });
      }
      saldo = saida.at(-1)!.saldo;
    });
    if (diario && saldo !== null && saldo !== diario.saldo) {
      saida.push({ ...diario, hora: "23:59:59", doc: "faltante", meio: "", valor: diario.saldo - saldo, saldo: diario.saldo, suspeito: true, faltante: true, diario: false });
    }
    fimAnterior = diario?.saldo ?? saldo;
  }

  const suspeitos = saida.flatMap((l, i) => (l.suspeito ? [i] : []));
  const movimentos: MovimentoExtrato[] = saida.map((l) =>
    l.faltante
      ? {
          data: l.data,
          lancamento: "Lançamento não lido",
          descricao: "",
          valorCentavos: l.valor,
          idBanco: `caixa|${l.data}|faltante|${l.valor}|${l.saldo}`,
          observacao: "A leitura do PDF pulou esta linha; o valor foi deduzido pelo saldo do dia. Confira no extrato.",
        }
      : {
          data: l.data,
          ...separarHistoricoCaixa(l.meio),
          valorCentavos: l.valor,
          idBanco: `caixa|${l.data}|${l.hora}|${l.valor}`,
        },
  );

  const saldosDoDia: ExtratoLido["saldosDoDia"] = [];
  if (saldoAnterior !== null && periodo) saldosDoDia.push({ data: periodo.inicio, saldoCentavos: saldoAnterior });
  for (const l of lidas.filter((x) => x.diario)) {
    const ultimo = saldosDoDia.at(-1);
    if (ultimo?.data === l.data) ultimo.saldoCentavos = l.saldo;
    else saldosDoDia.push({ data: l.data, saldoCentavos: l.saldo });
  }
  // O saldo anterior vale para o começo do período: ajusta a conferência para não contar o 1º dia duas vezes.
  const conferencia = conferirSaldos(
    movimentos,
    saldosDoDia.map((s, i) => (i === 0 && saldoAnterior !== null ? { ...s, data: diaAnterior(s.data) } : s)),
  );

  return {
    banco: "caixa",
    titular,
    agencia: conta?.split("/")[0]?.trim() ?? null,
    conta,
    periodo,
    movimentos,
    saldosDoDia: saldosDoDia.slice(saldoAnterior !== null ? 1 : 0),
    saldoInicialCentavos: saldoAnterior,
    diasQueNaoBatem: conferencia.diasQueNaoBatem,
    suspeitos,
    ilegiveis,
  };
}

function diaAnterior(data: DataISO): DataISO {
  const d = new Date(`${data}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
