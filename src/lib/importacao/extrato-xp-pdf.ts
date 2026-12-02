import { ehDataValida, type DataISO } from "../datas";
import { conferirSaldos, type ExtratoLido, type MovimentoExtrato } from "./extrato";
import { separarDescricaoXp } from "./extrato-xp-ocr";
import { ErroDeFormato } from "./fatura-xp-csv";

/**
 * Extrato da Conta Digital XP em PDF COM TEXTO (exportado do app: "extrato_de_03-09-2026_ate_02-12-2026.pdf").
 *
 *   "Banco XP S.A | Agência: 0001 | Conta: 12345678"
 *   "De: 03/09/2026 Até: 02/12/2026"
 *   "30/11/26 às 08:01:50   TED recebida de FULANO LTDA   R$ 787,50   R$ 787,50"   <- data, hora, descrição, valor, saldo
 *
 * Do mais novo para o mais antigo. A coluna de saldo confere cada linha.
 * Substitui o que foi lido antes por OCR no mesmo período (o texto é exato; o OCR erra dígitos).
 */

const LINHA =
  /^(\d{2})\/(\d{2})\/(\d{2,4})\s+às\s+(\d{2}:\d{2}:\d{2})\s+(.+?)\s+(-?)\s*R\$\s*([\d.]+,\d{2})\s+(-?)\s*R\$\s*([\d.]+,\d{2})\s*$/;

const centavos = (t: string) => Number(t.replace(/\./g, "").replace(",", ""));

export function ehExtratoXpTexto(linhas: string[]): boolean {
  return linhas.some((l) => /Conta Digital XP\s*\|\s*Extrato|Conta Digital Extrato/i.test(l));
}

function dataISO(dd: string, mm: string, aa: string): DataISO | null {
  const ano = aa.length === 2 ? `20${aa}` : aa;
  const d = `${ano}-${mm}-${dd}`;
  return ehDataValida(d) ? d : null;
}

export function lerExtratoXpTexto(linhasPdf: string[]): ExtratoLido & { substituiOcr: true } {
  if (!ehExtratoXpTexto(linhasPdf)) throw new ErroDeFormato("Não parece um extrato da Conta Digital XP.");
  // A fonte do PDF da XP desenha "tt" como ligadura sem código Unicode: o texto sai com um
  // byte nulo no lugar ("Fa\0o Drinkeria" = "Fatto Drinkeria").
  const linhas = linhasPdf.map((l) => l.replace(/\u0000/g, "tt").normalize("NFKC").replace(/\s+/g, " ").trim());
  const achar = (re: RegExp) => linhas.map((l) => re.exec(l)).find(Boolean) ?? null;

  const conta = achar(/Conta:\s*([\d-]+)/i)?.[1] ?? null;
  const agencia = achar(/Ag[eê]ncia:\s*(\d+)/i)?.[1] ?? null;
  const per = achar(/De:\s*(\d{2})\/(\d{2})\/(\d{4})\s*Até:\s*(\d{2})\/(\d{2})\/(\d{4})/i);
  const periodo = per ? { inicio: dataISO(per[1], per[2], per[3])!, fim: dataISO(per[4], per[5], per[6])! } : null;
  // O nome do titular vem na linha antes de "Banco XP S.A | Agência…" (às vezes na mesma linha).
  const titular = achar(/^([A-ZÀ-Ý][A-ZÀ-Ý ]{5,}?)\s+Banco XP S\.?A/)?.[1]?.trim() ?? null;

  type Lida = { data: DataISO; hora: string; texto: string; valor: number; saldo: number };
  const lidas: Lida[] = [];
  for (const l of linhas) {
    const m = LINHA.exec(l);
    if (!m) continue;
    const data = dataISO(m[1], m[2], m[3]);
    if (!data) continue;
    lidas.push({
      data,
      hora: m[4],
      texto: m[5],
      valor: (m[6] ? -1 : 1) * centavos(m[7]),
      saldo: (m[8] ? -1 : 1) * centavos(m[9]),
    });
  }
  // Sem lançamento no período também é válido (conta parada).
  if (lidas.length === 0 && !periodo) throw new ErroDeFormato("Nenhum lançamento encontrado no extrato da XP.");

  lidas.reverse(); // do mais antigo para o mais novo

  const movimentos: MovimentoExtrato[] = lidas.map((l) => {
    const { lancamento, descricao } = separarDescricaoXp(l.texto);
    return {
      data: l.data,
      // CPF/CNPJ que a XP cola no fim do nome ("Fulano de Tal 12345678901").
      lancamento,
      descricao: descricao.replace(/\s+\d{11,14}$/, ""),
      valorCentavos: l.valor,
      // Data e hora com segundos + valor + saldo: único e estável entre exportações.
      idBanco: `xp|${l.data}|${l.hora}|${l.valor}|${l.saldo}`,
    };
  });

  const saldosDoDia: ExtratoLido["saldosDoDia"] = [];
  for (const l of lidas) {
    const ultimo = saldosDoDia.at(-1);
    if (ultimo?.data === l.data) ultimo.saldoCentavos = l.saldo;
    else saldosDoDia.push({ data: l.data, saldoCentavos: l.saldo });
  }
  const conferencia = conferirSaldos(movimentos, saldosDoDia);

  return {
    banco: "xp",
    titular,
    agencia,
    conta,
    periodo,
    movimentos,
    saldosDoDia,
    saldoInicialCentavos: lidas.length ? lidas[0].saldo - lidas[0].valor : null,
    diasQueNaoBatem: conferencia.diasQueNaoBatem,
    substituiOcr: true,
  };
}
