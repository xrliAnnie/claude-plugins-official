import { describe, expect, test } from "bun:test";
import {
	DECISION_THREAD_FALLBACK_NOTE,
	fetchDecisionThreadNote,
} from "./decision-thread-note";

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

	test("the Bridge answers that this thread holds none of this Lead's asks → no note", async () => {
		const { fetchImpl } = fake(() => Response.json({ note: null }));
		expect(await fetchDecisionThreadNote("T1", env, fetchImpl, () => {})).toBeNull();
	});

	// Lead ruling on R13-F01 (question a19ce697): the resident rules no longer say to answer in
	// the own slow thread without @, so a note that could not be fetched is replaced by a fixed one.
	test.each([["BRIDGE_URL"], ["TEAMLEAD_API_TOKEN"], ["LEAD_ID"], ["PROJECT_NAME"]])(
		"env missing (%s) → no request, the fixed note",
		async (name) => {
			const { calls, fetchImpl } = fake(() => Response.json({ note: "附注" }));
			expect(await fetchDecisionThreadNote("T1", { ...env, [name]: "" }, fetchImpl, () => {})).toBe(
				DECISION_THREAD_FALLBACK_NOTE,
			);
			expect(calls).toEqual([]);
		},
	);

	test.each([
		["a timeout", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
		["the Bridge not running (connection refused)", () => Promise.reject(new TypeError("fetch failed"))],
		["a 503 (Bridge without an API token)", () => new Response("", { status: 503 })],
		["a 404 (an older Bridge)", () => new Response("", { status: 404 })],
		["a 500", () => new Response("", { status: 500 })],
		["a body that is not JSON", () => new Response("nope", { status: 200 })],
		["a non-string note", () => Response.json({ note: 7 })],
		["an empty note", () => Response.json({ note: "" })],
	])("%s → the fixed note, so the Lead still knows to answer", async (_label, response) => {
		const { fetchImpl } = fake(response as () => Response);
		expect(await fetchDecisionThreadNote("T1", env, fetchImpl, () => {})).toBe(
			DECISION_THREAD_FALLBACK_NOTE,
		);
	});

	test("the fixed note says to answer without @ here and where the asks and closeout are", () => {
		expect(DECISION_THREAD_FALLBACK_NOTE.split("\n")[0]).toBe(
			"—— Flywheel 附注（不是她的话；本串附注没取到，这是固定附注）——",
		);
		expect(DECISION_THREAD_FALLBACK_NOTE).toContain("不用 @ 也要回，直接在本串回");
		expect(DECISION_THREAD_FALLBACK_NOTE).toContain("覆盖 identity 里决定频道只在被 @ 时回");
		expect(DECISION_THREAD_FALLBACK_NOTE).toContain(
			"挂着的提问和结单见 runbooks/cross-dept.md 的 decision-room 一节",
		);
	});

	test("a failed lookup is logged without the token", async () => {
		const logs: string[] = [];
		const { fetchImpl } = fake(() => new Response("", { status: 500 }));
		await fetchDecisionThreadNote("T1", env, fetchImpl, (m) => logs.push(m));
		expect(logs.join("")).toContain("500");
		expect(logs.join("")).not.toContain("token");
	});
});
