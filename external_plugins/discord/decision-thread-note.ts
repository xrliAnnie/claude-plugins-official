/**
 * FLY-6555 — the closeout note for a #decision-room slow-round message.
 *
 * The plugin now hands the founder's words in a thread this bot owns straight to the
 * agent, so the Bridge's own notice (which named the pending asks and how to close
 * them) is not sent any more. This asks the Bridge for that text and returns it to be
 * appended to the message. Any failure returns null: her message is delivered as is.
 *
 * Side-effect free except the one request, so it is testable without server.ts.
 */
const TIMEOUT_MS = 1500;

export async function fetchDecisionThreadNote(
	threadId: string,
	env: Record<string, string | undefined> = process.env,
	fetchImpl: typeof fetch = fetch,
	log: (message: string) => void = (message) => {
		process.stderr.write(message);
	},
): Promise<string | null> {
	const { BRIDGE_URL, TEAMLEAD_API_TOKEN, LEAD_ID, PROJECT_NAME } = env;
	// Not wired (running outside a Flywheel Lead) → nothing to ask.
	if (!BRIDGE_URL || !TEAMLEAD_API_TOKEN || !LEAD_ID || !PROJECT_NAME) return null;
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
			return null;
		}
		const { note } = (await res.json()) as { note?: unknown };
		return typeof note === "string" && note.length > 0 ? note : null;
	} catch (error) {
		log(
			`[decision-room] closeout note unavailable thread=${threadId} ${error instanceof Error ? error.name : "error"}\n`,
		);
		return null;
	}
}
