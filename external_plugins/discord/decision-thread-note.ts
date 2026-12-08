/**
 * FLY-6555 — the closeout note for a #decision-room slow-round message.
 *
 * The plugin now hands the founder's words in a thread this bot owns straight to the
 * agent, so the Bridge's own notice (which named the pending asks and how to close
 * them) is not sent any more. This asks the Bridge for that text and returns it to be
 * appended to the message. When the Bridge answers that the thread holds none of this
 * Lead's asks, there is no note. When the note cannot be fetched (env missing, Bridge
 * down or slow, a bad answer), the fixed note below is returned instead: the resident
 * Lead rules do not carry the "answer without @ here" rule (Lead ruling on review
 * R13-F01, question a19ce697).
 *
 * Side-effect free except the one request, so it is testable without server.ts.
 */
const TIMEOUT_MS = 1500;

// FLY-6819: keep the first-line prefix aligned with flywheel/packages/teamlead/src/bridge/decision-room-answer.ts (DECISION_DIRECT_NOTE_MARK).
export const DECISION_THREAD_FALLBACK_NOTE = [
	"—— Flywheel 附注（不是她的话；本串附注没取到，这是固定附注）——",
	"这是 founder 在你开的 Decision Room 慢轮串里说的话，已直接送到你；不用 @ 也要回，直接在本串回（覆盖 identity 里决定频道只在被 @ 时回）；挂着的提问和结单见 runbooks/cross-dept.md 的 decision-room 一节。",
].join("\n");

export async function fetchDecisionThreadNote(
	threadId: string,
	env: Record<string, string | undefined> = process.env,
	fetchImpl: typeof fetch = fetch,
	log: (message: string) => void = (message) => {
		process.stderr.write(message);
	},
): Promise<string | null> {
	const { BRIDGE_URL, TEAMLEAD_API_TOKEN, LEAD_ID, PROJECT_NAME } = env;
	if (!BRIDGE_URL || !TEAMLEAD_API_TOKEN || !LEAD_ID || !PROJECT_NAME) {
		log(`[decision-room] closeout note unavailable (env missing) thread=${threadId}\n`);
		return DECISION_THREAD_FALLBACK_NOTE;
	}
	try {
		const res = await fetchImpl(`${BRIDGE_URL}/api/discord/decision-thread-note`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${TEAMLEAD_API_TOKEN}`,
			},
			body: JSON.stringify({ projectName: PROJECT_NAME, leadId: LEAD_ID, threadId }),
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!res.ok) {
			log(`[decision-room] closeout note unavailable status=${res.status} thread=${threadId}\n`);
			return DECISION_THREAD_FALLBACK_NOTE;
		}
		const { note } = (await res.json()) as { note?: unknown };
		if (note === null) return null;
		if (typeof note === "string" && note.length > 0) return note;
		log(`[decision-room] closeout note unavailable (bad answer) thread=${threadId}\n`);
		return DECISION_THREAD_FALLBACK_NOTE;
	} catch (error) {
		log(
			`[decision-room] closeout note unavailable thread=${threadId} ${error instanceof Error ? error.name : "error"}\n`,
		);
		return DECISION_THREAD_FALLBACK_NOTE;
	}
}
