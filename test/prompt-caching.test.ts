import { describe, expect, it } from "vitest";
import { rodarTurno } from "../src/agente/loop";
import { montarPrompt, TAMANHO_PREFIXO_FIXO } from "../src/agente/prompt";
import { type Cofre, ESTADO_INICIAL, type EstadoLead } from "../src/lead";
import { criarModelo, type Mensagem, pedidoAnthropic } from "../src/modelo";
import { criarContexto, criarMundo } from "./apoio";

type BlocoSistema = { type: string; text: string; cache_control?: { type: string } };

describe("Prompt Caching na rota Anthropic (cache_control ephemeral)", () => {
  it("separa o prefixo estático com cache_control do estado dinâmico da sessão e mantém o prefixo estável entre turnos", () => {
    const estadoComResumo: EstadoLead = {
      ...ESTADO_INICIAL,
      pendente: {
        turno: 1,
        totalCentavos: 215600,
        reserva: {
          imovel_id: "GRM-301",
          checkin: "2026-12-10",
          checkout: "2026-12-13",
          hospedes: 2,
          nome: "Maria Silva",
          telefone: "11999990000",
        },
      },
    };

    const turno1 = pedidoAnthropic(
      [
        { role: "system", content: montarPrompt(ESTADO_INICIAL, false), prefixoFixo: TAMANHO_PREFIXO_FIXO },
        { role: "user", content: "Quais imóveis vocês têm em Gramado?" },
      ],
      [],
      "high",
    );
    const turno2 = pedidoAnthropic(
      [
        { role: "system", content: montarPrompt(estadoComResumo, true), prefixoFixo: TAMANHO_PREFIXO_FIXO },
        { role: "user", content: "Posso confirmar?" },
      ],
      [],
      "high",
    );

    const sys1 = turno1.system as BlocoSistema[];
    const sys2 = turno2.system as BlocoSistema[];
    expect(Array.isArray(sys1)).toBe(true);
    expect(sys1).toHaveLength(2);
    expect(sys2).toHaveLength(2);

    // Bloco 0: instruções estáticas com cache_control ephemeral, byte-a-byte idêntico entre sessões.
    expect(sys1[0]!.type).toBe("text");
    expect(sys1[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect(sys1[0]!.text).toBe(sys2[0]!.text);
    expect(sys1[0]!.text).not.toContain("SITUAÇÃO DESTA CONVERSA");

    // Bloco 1: estado dinâmico da sessão sem cache_control, refletindo a mudança de estado.
    expect(sys1[1]!.cache_control).toBeUndefined();
    expect(sys2[1]!.cache_control).toBeUndefined();
    expect(sys1[1]!.text).toContain("SITUAÇÃO DESTA CONVERSA");
    expect(sys1[1]!.text).toContain("Nenhum resumo aguardando confirmação.");
    expect(sys2[1]!.text).toContain("Resumo já mostrado ao hóspede");
    expect(sys2[1]!.text).toContain("Esta conversa já foi passada para uma pessoa");
  });

  it("rodarTurno envia cache_control para Anthropic e remove prefixoFixo ao cair no reserva chat completions", async () => {
    const pedidos: { modelo: string; entrada: Record<string, unknown> }[] = [];
    const ai = {
      run: async (modelo: string, entrada: Record<string, unknown>) => {
        pedidos.push({ modelo, entrada });
        if (modelo.startsWith("anthropic/")) throw new Error("500 overloaded");
        return { choices: [{ message: { content: "Atendemos Gramado e Rio." } }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
      },
    } as unknown as Ai;

    let estado: EstadoLead = ESTADO_INICIAL;
    const cofre: Cofre = { ler: () => estado, salvar: (e) => { estado = e; } };
    const modelo = criarModelo(ai, "anthropic/claude-haiku-5.5", { reserva: "@cf/zai-org/glm-5.3-flash", gateway: "gw" });

    const saida = await rodarTurno({
      mensagem: "Quais cidades vocês atendem?",
      historico: [],
      houveHandoff: false,
      contexto: criarContexto(criarMundo(), cofre, 1, "Quais cidades vocês atendem?"),
      modelo,
      prazo: Date.now() + 5_000,
    });

    expect(saida.reply).toBe("Atendemos Gramado e Rio.");
    expect(pedidos).toHaveLength(2);

    const sysAnthropic = pedidos[0]!.entrada.system as BlocoSistema[];
    expect(Array.isArray(sysAnthropic)).toBe(true);
    expect(sysAnthropic[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect(sysAnthropic[1]!.cache_control).toBeUndefined();
    expect(sysAnthropic[1]!.text).toContain("SITUAÇÃO DESTA CONVERSA");

    // Na rota chat completions (reserva), o campo interno prefixoFixo nunca vaza no payload.
    const msgsReserva = pedidos[1]!.entrada.messages as Record<string, unknown>[];
    expect(msgsReserva[0]!.role).toBe("system");
    expect("prefixoFixo" in msgsReserva[0]!).toBe(false);
    expect(String(msgsReserva[0]!.content)).toContain("SITUAÇÃO DESTA CONVERSA");
  });

  it("trata bordas de prefixoFixo (inválido ou só espaços faz fallback; teto de 4 breakpoints; conferência no meio da conversa)", async () => {
    for (const invalido of [0, -1, Number.NaN, 1.5, 999]) {
      const p = pedidoAnthropic(
        [{ role: "system", content: "Regras curtas.", prefixoFixo: invalido }, { role: "user", content: "oi" }],
        [],
        undefined,
      );
      expect(p.system).toBe("Regras curtas.");
    }

    // Prefixo somente whitespace não gera bloco vazio nem cache_control.
    const soEspacos = pedidoAnthropic(
      [{ role: "system", content: "   \n\tResto.", prefixoFixo: 4 }, { role: "user", content: "oi" }],
      [],
      undefined,
    );
    expect(soEspacos.system).toBe("   \n\tResto.");

    // Invariante de acoplamento entre montarPrompt e TAMANHO_PREFIXO_FIXO.
    const completo = montarPrompt(ESTADO_INICIAL, false);
    expect(completo.slice(TAMANHO_PREFIXO_FIXO)).toMatch(/^\n\nSITUAÇÃO DESTA CONVERSA\n/);

    const soEstatico: Mensagem[] = [
      { role: "system", content: "Regras fixas.", prefixoFixo: "Regras fixas.".length },
      { role: "user", content: "oi" },
    ];
    expect(pedidoAnthropic(soEstatico, [], undefined).system).toEqual([
      { type: "text", text: "Regras fixas.", cache_control: { type: "ephemeral" } },
    ]);

    // Teto da API Anthropic: no máximo 4 breakpoints cache_control, ignorando system somente whitespace.
    const muitos: Mensagem[] = [
      { role: "system", content: "B1", prefixoFixo: 2 },
      { role: "system", content: "B2", prefixoFixo: 2 },
      { role: "system", content: "   " },
      { role: "system", content: "B3", prefixoFixo: 2 },
      { role: "system", content: "B4", prefixoFixo: 2 },
      { role: "system", content: "B5", prefixoFixo: 2 },
      { role: "user", content: "oi" },
    ];
    const sysMuitos = pedidoAnthropic(muitos, [], undefined).system as BlocoSistema[];
    expect(sysMuitos).toHaveLength(5);
    expect(sysMuitos.filter((b) => b.cache_control !== undefined)).toHaveLength(4);
    expect(sysMuitos[4]).toEqual({ type: "text", text: "B5" });

    // System com prefixoFixo + CONFERÊNCIA AUTOMÁTICA no meio da conversa: conferência vira bloco user.
    const comConferencia = pedidoAnthropic(
      [
        { role: "system", content: completo, prefixoFixo: TAMANHO_PREFIXO_FIXO },
        { role: "user", content: "Quanto fica?" },
        { role: "assistant", content: "Rascunho reprovado." },
        { role: "system", content: "CONFERÊNCIA AUTOMÁTICA: corrija." },
      ],
      [],
      undefined,
    ) as { system: BlocoSistema[]; messages: { role: string; content: { type: string; text: string }[] }[] };
    expect(comConferencia.system[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect(comConferencia.messages.at(-1)).toEqual({
      role: "user",
      content: [{ type: "text", text: "CONFERÊNCIA AUTOMÁTICA: corrija." }],
    });

    // Propriedade própria `{ prefixoFixo: undefined }` também é removida na rota chat completions.
    let capturado: Record<string, unknown> | undefined;
    const ai = {
      run: async (_m: string, entrada: Record<string, unknown>) => {
        capturado = entrada;
        return { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
      },
    } as unknown as Ai;
    await criarModelo(ai, "@cf/zai-org/glm-5.3-flash", {})(
      [{ role: "system", content: "Regras.", prefixoFixo: undefined }, { role: "user", content: "oi" }],
      [],
    );
    const primeiraMsg = (capturado?.messages as Record<string, unknown>[])[0]!;
    expect("prefixoFixo" in primeiraMsg).toBe(false);
  });
});
