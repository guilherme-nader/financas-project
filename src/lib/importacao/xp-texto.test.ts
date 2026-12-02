import { describe, expect, it } from "vitest";
import { ehExtratoXpTexto, lerExtratoXpTexto } from "./extrato-xp-pdf";

// Dados fictícios, no layout do PDF com texto da Conta Digital XP (como linhasDoPdf devolve).
const LINHAS = [
  "02/12/2026 14:17:05  Conta Digital XP | Extrato",
  "FULANA DE TAL SOUZA  Banco XP S.A | Agência: 0001 | Conta: 12345678",
  "Documento: 000.000.000-00  De: 03/09/2026 Até: 02/12/2026",
  "Saldo disponível no final do período filtrado: R$ 1.287,50",
  "Data  Descrição  Valor  Saldo",
  "30/11/26 às 08:01:50  TED recebida de EMPRESA EXEMPLO LTDA  R$ 787,50  R$ 1.287,50",
  "23/11/26 às 14:01:01  Pix enviado para Ciclano Pereira 12345678901  -R$ 30.453,26  R$ 500,00",
  "23/11/26 às 14:00:32  Transferência recebida da conta investimento  R$ 30.453,26  R$ 30.953,26",
  "10/11/26 às 10:55:14  PAGAMENTO DE FATURA  -R$ 7.831,82  R$ 500,00",
  "09/11/26 às 14:21:17  Pix recebido de Beltrana Lima  R$ 8.331,82  R$ 8.331,82",
];

describe("extrato da Conta Digital XP em PDF com texto", () => {
  const ex = lerExtratoXpTexto(LINHAS);

  it("reconhece o formato e lê conta, titular e período", () => {
    expect(ehExtratoXpTexto(LINHAS)).toBe(true);
    expect(ex.conta).toBe("12345678");
    expect(ex.titular).toBe("FULANA DE TAL SOUZA");
    expect(ex.periodo).toEqual({ inicio: "2026-09-03", fim: "2026-12-02" });
  });

  it("lê os lançamentos do mais antigo para o mais novo, com sinal", () => {
    expect(ex.movimentos.map((m) => m.valorCentavos)).toEqual([833182, -783182, 3045326, -3045326, 78750]);
    expect(ex.movimentos[0]).toMatchObject({ data: "2026-11-09", lancamento: "Pix recebido", descricao: "Beltrana Lima" });
    expect(ex.movimentos[3].descricao).toBe("Ciclano Pereira");
  });

  it("confere os saldos e calcula o saldo de abertura", () => {
    expect(ex.diasQueNaoBatem).toEqual([]);
    expect(ex.saldoInicialCentavos).toBe(0);
    expect(ex.saldosDoDia.at(-1)).toEqual({ data: "2026-11-30", saldoCentavos: 128750 });
  });

  it("identificador estável com data, hora, valor e saldo", () => {
    expect(ex.movimentos[0].idBanco).toBe("xp|2026-11-09|14:21:17|833182|833182");
  });
});

describe("ligadura da fonte da XP", () => {
  it("byte nulo no lugar de 'tt' vira 'tt'", () => {
    const ex = lerExtratoXpTexto([...LINHAS.slice(0, 5), "21/08/26 às 06:30:18  Pix enviado para Fa\u0000o Drinkeria Ltda  -R$ 56,35  R$ 0,00"]);
    expect(ex.movimentos[0].descricao).toBe("Fatto Drinkeria Ltda");
  });
});
