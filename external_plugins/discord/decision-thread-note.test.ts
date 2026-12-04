import { describe, expect, test } from "bun:test";
import { fetchDecisionThreadNote } from "./decision-thread-note";

const env = {
	BRIDGE_URL: "http://localhost:9999",
	TEAMLEAD_API_TOKEN: "token",
	LEAD_ID: "lead",
	PROJECT_NAME: "flywheel",
};

function fake(response: () => Response | Promise<Response>) {
	const calls: Array<{ url: string; init: RequestInit }> = [];
	const fetchImpl = (async (url: unknown, init?: RequestInit) => {
		calls.push({ url: String(url), init: init ?? {} });
		return response();
	}) as typeof fetch;
	return { calls, fetchImpl };
}

describe("FLY-6555 fetchDecisionThreadNote", () => {
	test("asks the Bridge for this Lead's note on the thread and returns it", async () => {
		const { calls, fetchImpl } = fake(() => Response.json({ note: "附注" }));
		expect(await fetchDecisionThreadNote("T1", env, fetchImpl, () => {})).toBe("附注");
		expect(calls[0]!.url).toBe("http://localhost:9999/api/discord/decision-thread-note");
		expect(calls[0]!.init.method).toBe("POST");
		expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe("Bearer token");
		expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
			projectName: "flywheel",
			leadId: "lead",
			threadId: "T1",
		});
		expect(calls[0]!.init.signal).toBeDefined();
	});

	test.each([["BRIDGE_URL"], ["TEAMLEAD_API_TOKEN"], ["LEAD_ID"], ["PROJECT_NAME"]])(
		"not wired (%s missing) → no request, no note",
		async (name) => {
			const { calls, fetchImpl } = fake(() => Response.json({ note: "附注" }));
			expect(await fetchDecisionThreadNote("T1", { ...env, [name]: "" }, fetchImpl, () => {})).toBeNull();
			expect(calls).toEqual([]);
		},
	);

	test.each([
		["a null note", () => Response.json({ note: null })],
		["a non-string note", () => Response.json({ note: 7 })],
		["an empty note", () => Response.json({ note: "" })],
		["a body that is not JSON", () => new Response("nope", { status: 200 })],
		["a 404 (an older Bridge)", () => new Response("", { status: 404 })],
		["a 500", () => new Response("", { status: 500 })],
		["a network error", () => Promise.reject(new Error("down"))],
	])("%s → no note, so the message is still delivered", async (_label, response) => {
		const logs: string[] = [];
		const { fetchImpl } = fake(response as () => Response);
		expect(await fetchDecisionThreadNote("T1", env, fetchImpl, (m) => logs.push(m))).toBeNull();
	});

	test("a failed lookup is logged without the token", async () => {
		const logs: string[] = [];
		const { fetchImpl } = fake(() => new Response("", { status: 500 }));
		await fetchDecisionThreadNote("T1", env, fetchImpl, (m) => logs.push(m));
		expect(logs.join("")).toContain("500");
		expect(logs.join("")).not.toContain("token");
	});
});
