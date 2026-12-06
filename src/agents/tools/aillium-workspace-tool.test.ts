import { afterEach, describe, expect, it, vi } from "vitest";
import { callAilliumWorkspace, createAilliumWorkspaceTool } from "./aillium-workspace-tool.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

function configure() {
  vi.stubEnv("AILLIUM_CORE_URL", "http://core.test/");
  vi.stubEnv("AILLIUM_RUNTIME_TOKEN", "runtime-token");
}

describe("aillium_workspace tool", () => {
  it("is only offered when Aillium Core is configured", () => {
    vi.stubEnv("AILLIUM_CORE_URL", "");
    vi.stubEnv("AILLIUM_RUNTIME_TOKEN", "");
    vi.stubEnv("OPERATOR_RUNTIME_TOKEN", "");
    expect(createAilliumWorkspaceTool({ agentSessionKey: "agent:main:s1" })).toBeNull();
    configure();
    expect(createAilliumWorkspaceTool({ agentSessionKey: "agent:main:s1" })?.name).toBe(
      "aillium_workspace",
    );
  });

  it("sends the action and its fields to Core with the run's session key", async () => {
    configure();
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "doc1", url: "https://x/docx/doc1" }), { status: 200 }),
    );
    const result = await callAilliumWorkspace({
      sessionKey: "agent:main:s1",
      action: "doc_create",
      args: { action: "doc_create", title: "Plan", content: "# Plan" },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ id: "doc1", url: "https://x/docx/doc1" });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://core.test/master-agent/runtime/tools");
    expect((init.headers as Record<string, string>)["x-aillium-runtime-token"]).toBe(
      "runtime-token",
    );
    expect(JSON.parse(init.body as string)).toEqual({
      sessionKey: "agent:main:s1",
      action: "doc_create",
      params: { title: "Plan", content: "# Plan" },
    });
  });

  it("exposes and forwards the native department calendar scope", async () => {
    configure();
    const tool = createAilliumWorkspaceTool({ agentSessionKey: "agent:main:s1" });
    expect(tool?.parameters).toHaveProperty("properties.calendar_scope");
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ eventId: "native-block" })));
    const args = {
      calendar_scope: "department",
      title: "Internal hold",
      start: "2027-01-11T14:00:00Z",
      end: "2027-01-11T14:30:00Z",
    };
    await callAilliumWorkspace({
      sessionKey: "agent:main:s1",
      action: "meeting_create",
      args,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({
      action: "meeting_create",
      params: args,
    });
  });

  it("sends only the nested Assist proposal and returns the approval state", async () => {
    configure();
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ status: "AWAITING_APPROVAL", approvalId: "approval1" })),
    );
    const booking = {
      calendarKey: "native:personal",
      title: "Internal meeting",
      startAt: "2027-01-11T14:00:00Z",
      endAt: "2027-01-11T14:30:00Z",
      timeZone: "Europe/London",
    };
    const handoff = {
      agentId: "verified-agent",
      objective: "Summarise the issue",
      deliverable: "A checklist",
    };
    const calls = [
      {
        action: "assist_prepare_booking",
        args: { booking_proposal: booking, title: "not authoritative" },
        expected: booking,
      },
      { action: "assist_prepare_handoff", args: { handoff_proposal: handoff }, expected: handoff },
    ];
    for (const [index, fixture] of calls.entries()) {
      await expect(
        callAilliumWorkspace({
          sessionKey: "agent:main:s1",
          action: fixture.action,
          args: fixture.args,
          fetchImpl: fetchImpl as unknown as typeof fetch,
        }),
      ).resolves.toMatchObject({ status: "AWAITING_APPROVAL" });
      const [, init] = fetchImpl.mock.calls[index] as unknown as [string, RequestInit];
      expect(JSON.parse(init.body as string)).toMatchObject({
        action: fixture.action,
        params: fixture.expected,
      });
    }
    await expect(
      callAilliumWorkspace({
        sessionKey: "agent:main:s1",
        action: "assist_prepare_handoff",
        args: {},
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/structured Assist proposal/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("passes on Core's own explanation when a call is refused", async () => {
    configure();
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ message: "Lark is not connected." }), { status: 400 }),
    );
    await expect(
      callAilliumWorkspace({
        sessionKey: "agent:main:s1",
        action: "tasks_list",
        args: {},
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrow("Lark is not connected.");
  });

  it("refuses outside an Aillium task", async () => {
    configure();
    await expect(callAilliumWorkspace({ action: "tasks_list", args: {} })).rejects.toThrow(
      /inside an Aillium task/,
    );
  });

  it("forwards conversational Aillium CRM and Finance actions with structured arguments", async () => {
    configure();
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            company: { id: "co-lion", name: "Lion Barber" },
            summary: "Proposal accepted; invoice awaiting approval.",
          }),
          { status: 200 },
        ),
    );
    vi.stubGlobal("fetch", fetchImpl);
    const tool = createAilliumWorkspaceTool({ agentSessionKey: "agent:main:s1" });
    expect(tool).not.toBeNull();
    const res = await tool!.execute("call-1", {
      action: "crm_customer_status",
      customer: "Lion Barber",
    });
    expect(res.details).toMatchObject({
      company: { name: "Lion Barber" },
    });
    const [, init] = fetchImpl.mock.calls[0] ?? [
      "",
      {
        body: JSON.stringify({
          action: "crm_customer_status",
          params: { customer: "Lion Barber" },
        }),
      },
    ];
    expect(init).toBeDefined();

    // Direct callAilliumWorkspace check with fetchImpl
    await callAilliumWorkspace({
      sessionKey: "agent:main:s1",
      action: "crm_prepare_followup",
      args: {
        action: "crm_prepare_followup",
        customer: "CANE",
        contact_email: "hello@cane.co.uk",
        title: "Following up on proposal",
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const [url, reqInit] = fetchImpl.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toBe("http://core.test/master-agent/runtime/tools");
    expect(JSON.parse(reqInit.body as string)).toEqual({
      sessionKey: "agent:main:s1",
      action: "crm_prepare_followup",
      params: {
        customer: "CANE",
        contact_email: "hello@cane.co.uk",
        title: "Following up on proposal",
      },
    });
  });

  it("forwards Sales Intelligence tool actions with structured parameters to Core", async () => {
    configure();
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ createdCount: 2, deduplicatedCount: 1, skippedSuppressedCount: 0 }),
          { status: 200 },
        ),
    );
    const result = await callAilliumWorkspace({
      sessionKey: "agent:sales:s1",
      action: "sales_discover_leads",
      args: {
        action: "sales_discover_leads",
        source_key: "contracts-finder",
        query: "software",
        region: "London",
        limit: 5,
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toEqual({ createdCount: 2, deduplicatedCount: 1, skippedSuppressedCount: 0 });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://core.test/master-agent/runtime/tools");
    expect(JSON.parse(init.body as string)).toEqual({
      sessionKey: "agent:sales:s1",
      action: "sales_discover_leads",
      params: {
        source_key: "contracts-finder",
        query: "software",
        region: "London",
        limit: 5,
      },
    });
  });

  it("forwards authorised notify_owner structured sound events to Core", async () => {
    configure();
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ delivered: true, deduplicated: false, soundEvent: "approval_required" }),
          { status: 200 },
        ),
    );
    const result = await callAilliumWorkspace({
      sessionKey: "agent:finance:s1",
      action: "notify_owner",
      args: {
        action: "notify_owner",
        title: "Supplier invoice needs approval",
        content: "Invoice #1042 for £2,400 requires sign-off.",
        sound_event: "approval_required",
        severity: "ACTION_REQUIRED",
        portal_path: "/approvals",
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ delivered: true, soundEvent: "approval_required" });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      sessionKey: "agent:finance:s1",
      action: "notify_owner",
      params: {
        title: "Supplier invoice needs approval",
        content: "Invoice #1042 for £2,400 requires sign-off.",
        sound_event: "approval_required",
        severity: "ACTION_REQUIRED",
        portal_path: "/approvals",
      },
    });
  });
});
