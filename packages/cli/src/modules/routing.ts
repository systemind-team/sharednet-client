/**
 * The activation slot with a file of somebody's own (`--message-routing ./route.py`): whom a message wakes. The built-in ways
 * are in goal-run.ts (`routeWake`). See own.ts for how a file is asked.
 *
 *   asked with the team         answers {"tell": "what wakes whom, for the agents"}
 *   asked about each message    answers {"wake": ["codex-2"]}, or {"wake": []} for nobody
 *
 * What it leaves asleep is not hidden: `sharednet read` shows it, and the record has it (`routing.ndjson`).
 */
import { askOwn, findOwn, tellOf, wrong, type OwnModule, type Teammate } from "./own.ts";

export const ROUTING_FLAG = "--message-routing";

function wakeOf(own: OwnModule, answer: Record<string, unknown>, names: readonly string[]): string[] {
  if (!Array.isArray(answer.wake)) throw wrong(own, `about a message it has to answer {"wake": [names]}, and it answered ${JSON.stringify(answer).slice(0, 200)}`);
  const stranger = answer.wake.find((name) => !names.includes(name as string));
  if (stranger !== undefined) throw wrong(own, `${JSON.stringify(stranger)} is not on the team: ${names.join(", ")}.`);
  return answer.wake as string[];
}

/** Finds the file, asks what the agents are to be told, and tries it on a message, so that a mistake in it costs no model call. */
export async function openRouting(given: string, team: readonly Teammate[], cwd: string): Promise<OwnModule> {
  const own = findOwn(ROUTING_FLAG, given, cwd);
  own.tell = tellOf(own, await askOwn(own, { team }));
  wakeOf(own, await askOwn(own, { team, message: { from: team[0]!.name, text: "Hello." } }), team.map(({ name }) => name));
  return own;
}

/** Whom each message wakes. Every seat asks about the same messages, so an answer is kept. */
export class OwnRouting {
  private readonly answers = new Map<number, Promise<readonly string[] | null>>();
  private readonly own: OwnModule;
  private readonly team: () => readonly Teammate[];
  private readonly say: (line: string) => void;

  constructor(own: OwnModule, team: () => readonly Teammate[], say: (line: string) => void) {
    this.own = own;
    this.team = team;
    this.say = say;
  }

  /** The names it wakes. When the file fails, everybody, and the person is told: a message too many costs a turn, one too few may cost the goal. */
  wakes(message: { sequence: number; content: string; sender?: { name?: string | null } }): Promise<readonly string[] | null> {
    let answer = this.answers.get(message.sequence);
    if (!answer) {
      const team = this.team();
      answer = askOwn(this.own, { team, message: { from: message.sender?.name ?? "", text: message.content } })
        .then((said) => wakeOf(this.own, said, team.map(({ name }) => name)))
        .catch((error: unknown) => {
          this.say(`#${message.sequence} wakes everybody: ${error instanceof Error ? error.message : "error"}`);
          return null;
        });
      this.answers.set(message.sequence, answer);
    }
    return answer;
  }
}
