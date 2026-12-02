import { describe, expect, it } from "vitest";
import { separarDescricaoXp } from "./extrato-xp-ocr";
import { casarTransferencias, ehPixSemNome } from "./parear-puro";

const mov = (id: string, contaId: string, data: string, valor: number) => ({ id, contaId, data, valor });

describe("pareamento de transferências", () => {
  it("liga saída e entrada de mesmo valor em contas diferentes", () => {
    const r = casarTransferencias([mov("s", "A", "2026-06-24", -10000), mov("e", "B", "2026-06-25", 10000)], []);
    expect(r.pares).toEqual([["s", "e"]]);
    expect(r.viraramTransferencia).toEqual([]);
  });

  it("Pix sem nome que casa com uma transferência própria solta vira o outro lado", () => {
    const r = casarTransferencias(
      [mov("nubank", "N", "2026-06-30", 297283)],
      [mov("itau-saida", "I", "2026-06-30", -297283), mov("itau-entrada", "I", "2026-06-30", 297283)],
    );
    expect(r.pares).toEqual([["nubank", "itau-saida"]]);
    expect(r.viraramTransferencia).toEqual(["itau-saida"]);
  });

  it("prefere a transferência de verdade ao Pix sem nome", () => {
    const r = casarTransferencias(
      [mov("s", "A", "2026-06-24", -500), mov("e", "B", "2026-06-24", 500)],
      [mov("x", "C", "2026-06-24", 500)],
    );
    expect(r.pares).toEqual([["s", "e"]]);
    expect(r.viraramTransferencia).toEqual([]);
  });

  it("não usa Pix sem nome da mesma conta nem com mais de 3 dias", () => {
    const r = casarTransferencias([mov("s", "A", "2026-06-01", -500)], [mov("x", "A", "2026-06-01", 500), mov("y", "B", "2026-06-05", 500)]);
    expect(r.pares).toEqual([]);
  });

  it("reconhece Pix sem nome", () => {
    expect(ehPixSemNome("PIX ENVIADO")).toBe(true);
    expect(ehPixSemNome("Pix recebido")).toBe(true);
    expect(ehPixSemNome("FULANO DE TAL")).toBe(false);
    expect(ehPixSemNome(null)).toBe(false);
  });

  it("Pix devolvido na XP separa o nome", () => {
    expect(separarDescricaoXp("Pix Devolvido para Fulano de Tal")).toEqual({ lancamento: "Pix devolvido", descricao: "Fulano de Tal" });
  });
});
