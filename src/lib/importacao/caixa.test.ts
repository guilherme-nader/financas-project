import { describe, expect, it } from "vitest";
import { ehExtratoCaixa, lerExtratoCaixaOcr, separarHistoricoCaixa } from "./extrato-caixa-ocr";

// Texto como sai do OCR (dados fictícios), com os erros típicos: "€" no lugar de "C", "|", letra grudada.
const OCR = [
  "Extrato por período",
  "Cliente FULANO DE TAL",
  "Conta 1234 / 3701.000000000001-1",
  "Período dos lançamentos 01/03/2026 até 31/03/2026",
  "SALDO ANTERIOR R$ 1.000,00 €",
  "Lançamentos Nr. Doc Histórico/Complemento Favorecido CPF/CNPJ Valor Saldo",
  "16/03/2026 - 00:00:00 000000 SALDO DIA 0,00 € 0,00 €",
  "16/03/2026 - 06:20:15 160620 | PIX ENVIADO Prefeitura de Exemplo **715.383/0*** 300,00 D 0,00 €",
  "10/03/2026 - 00:00:00 000000 SALDO DIA 0,00 € 300,00",
  "10/03/2026 - 16:00:27 101600 DEPOSITO DINH LOTERICO 300,00 € 300,00 €",
  "09/03/2026 - 00:00:00 000000 SALDO DIA 0,00 € 0,00 €",
  "09/03/2026 - 00:49:07 000000 DEBITO PRESTACAO HAB 1.000,00D  0,00C",
];

describe("extrato por período da Caixa (OCR)", () => {
  const ex = lerExtratoCaixaOcr(OCR);

  it("reconhece o formato, conta e período", () => {
    expect(ehExtratoCaixa(OCR)).toBe(true);
    expect(ex.periodo).toEqual({ inicio: "2026-03-01", fim: "2026-03-31" });
    expect(ex.saldoInicialCentavos).toBe(100000);
  });

  it("lê os lançamentos em ordem, com crédito/débito e sem as linhas de SALDO DIA", () => {
    expect(ex.movimentos.map((m) => [m.data, m.lancamento, m.descricao, m.valorCentavos])).toEqual([
      ["2026-03-09", "DEBITO PRESTACAO HAB", "", -100000],
      ["2026-03-10", "DEPOSITO DINH LOTERICO", "", 30000],
      ["2026-03-16", "PIX ENVIADO", "Prefeitura de Exemplo", -30000],
    ]);
  });

  it("confere o saldo linha a linha e dia a dia", () => {
    expect(ex.suspeitos).toEqual([]);
    expect(ex.diasQueNaoBatem).toEqual([]);
    expect(ex.ilegiveis).toEqual([]);
  });

  it("valor com dígito errado é corrigido pelo saldo", () => {
    const errado = lerExtratoCaixaOcr(OCR.map((l) => l.replace("DEPOSITO DINH LOTERICO 300,00", "DEPOSITO DINH LOTERICO 800,00")));
    expect(errado.movimentos[1].valorCentavos).toBe(30000);
    expect(errado.suspeitos).toEqual([]);
  });

  it("linha que o OCR pulou vira lançamento faltante, deduzido pelo saldo do dia", () => {
    const pulou = lerExtratoCaixaOcr(OCR.filter((l) => !l.includes("PIX ENVIADO")));
    const faltante = pulou.movimentos.find((m) => m.lancamento === "Lançamento não lido");
    expect(faltante).toMatchObject({ data: "2026-03-16", valorCentavos: -30000 });
    expect(pulou.suspeitos).toHaveLength(1);
    expect(pulou.diasQueNaoBatem).toEqual([]);
  });

  it("aceita os erros do OCR do navegador (documento com letras, travessões, letra C/D faltando)", () => {
    const sujo = lerExtratoCaixaOcr(
      OCR.map((l) => l.replace("09/03/2026 - 00:49:07 000000", "09/03/2026 - 00:49:07 DOOOG0 —").replace("300,00 € 300,00 €", "300,00 € —300,00€C")),
    );
    expect(sujo.ilegiveis).toEqual([]);
    expect(sujo.movimentos).toHaveLength(3);
  });

  it("lançamentos com o mesmo horário ficam na ordem em que aconteceram", () => {
    const empate = lerExtratoCaixaOcr([
      ...OCR.slice(0, 4),
      "SALDO ANTERIOR R$ 100,00 C",
      "02/03/2026 - 00:00:00 000000 SALDO DIA 0,00 C 160,00 C",
      "02/03/2026 - 02:36:08 600107 CREDITO FGTS Fgts pagto Credito **000.000/0*** 10,00 C 160,00 C",
      "02/03/2026 - 02:36:08 600107 CREDITO FGTS Fgts pagto Credito **000.000/0*** 50,00 C 150,00 C",
    ]);
    expect(empate.movimentos.map((m) => m.valorCentavos)).toEqual([5000, 1000]);
    expect(empate.suspeitos).toEqual([]);
  });

  it("separa histórico, favorecido e CPF mascarado", () => {
    expect(separarHistoricoCaixa("PIX RECEBIDO Fulano de Ta ***.123.456***")).toEqual({ lancamento: "PIX RECEBIDO", descricao: "Fulano de Ta" });
    expect(separarHistoricoCaixa("RECEBIMENTO TED Empresa Ltda **788.643/0***")).toEqual({ lancamento: "RECEBIMENTO TED", descricao: "Empresa Ltda" });
    expect(separarHistoricoCaixa("PIX ENVIADO Fulano de Ta BO3,456***")).toEqual({ lancamento: "PIX ENVIADO", descricao: "Fulano de Ta" });
  });
});
