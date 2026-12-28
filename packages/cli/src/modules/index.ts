/**
 * The harness's module slots, beside its fixed core (containers, network, accounts, the turn
 * loop, the record). Each slot has one default, today's behaviour, so a `goal run` without module
 * options runs exactly as before; a run that sets them records which it used (`modules` in the
 * run record), so two runs can be told apart by their modules alone.
 *
 *   slot         option(s)                                       default          module file
 *   team         --roster, --recruit                             names, none      team.ts, recruit.ts
 *   state        --task-judge, --activity-view, --task-board     off, off, off    state.ts, runner-view.ts
 *   topology     --topology                                      all              topology.ts
 *   protocol     --message-schema                                free             protocol.ts
 *   activation   --message-routing                               broadcast        goal-run.ts, routing.ts
 *   information  --probe, --probe-every                          none             information.ts
 *   workspace    --workspaces, --merge-check, --hand-in-check,   shared           workspaces.ts
 *                --merge-on
 *
 * --topology, --message-routing and --message-schema also take a file of somebody's own (own.ts).
 * docs/modules/README.md has a page for every option, and says how to add one.
 */
import type { Probe } from "./information.ts";
import { describeOwn, type OwnModule, type Teammate } from "./own.ts";
import { schemaForSeat, type MessageSchema } from "./protocol.ts";
import type { ActivityView, TaskBoard, TaskJudge } from "./state.ts";
import type { Roster } from "./team.ts";
import type { Topology } from "./topology.ts";
import type { Workspaces } from "./workspaces.ts";

export interface HarnessModules {
  taskJudge: TaskJudge;
  activityView: ActivityView;
  topology: Topology;
  messageSchema: MessageSchema;
  probe: Probe | null;
  /** Whom a message wakes, by a file of somebody's own. Left out: one of the built-in ways. */
  routing?: OwnModule;
  /** Left out: names only. */
  roster?: Roster;
  /** How many the team may have had in all, when its agents may bring in others; and how many it starts with. Left out: nobody can be brought in. */
  recruit?: number;
  recruitStart?: number;
  /** Left out: off. */
  taskBoard?: TaskBoard;
  /** Left out: one workspace every seat shares. */
  workspaces?: Workspaces;
}

export const DEFAULT_MODULES: HarnessModules = Object.freeze({
  taskJudge: "off",
  activityView: false,
  topology: Object.freeze({ kind: "all" }) as Topology,
  messageSchema: "free",
  probe: null,
}) as HarnessModules;

export function isDefaultModules(modules: HarnessModules): boolean {
  return modules.taskJudge === "off" && !modules.activityView && modules.topology.kind === "all" && modules.messageSchema === "free" && modules.probe === null && !modules.routing
    && (modules.roster ?? "names") === "names" && (modules.taskBoard ?? "off") === "off" && !modules.recruit && (modules.workspaces?.kind ?? "shared") === "shared";
}

function describeTopology(topology: Topology): unknown {
  if (topology.kind === "own") return { ...(topology.own ? describeOwn(topology.own) : { program: topology.given }), reaches: topology.reaches };
  return topology.kind === "islands" ? `islands:${topology.count}` : "all";
}

/** What a run record says about its modules. */
export function describeModules(modules: HarnessModules): Record<string, unknown> {
  // A slot at its default adds nothing, so a record is what it was before the slot existed.
  return {
    state: { task_judge: modules.taskJudge, activity_view: modules.activityView, ...((modules.taskBoard ?? "off") === "off" ? {} : { task_board: modules.taskBoard }) },
    ...((modules.roster ?? "names") === "names" && !modules.recruit ? {} : { team: { ...((modules.roster ?? "names") === "names" ? {} : { roster: modules.roster }), ...(modules.recruit ? { recruit: modules.recruit, start: modules.recruitStart } : {}) } }),
    topology: describeTopology(modules.topology),
    protocol: typeof modules.messageSchema === "string" ? modules.messageSchema : describeOwn(modules.messageSchema),
    ...(modules.routing ? { activation: describeOwn(modules.routing) } : {}),
    information: modules.probe ? { probe: modules.probe.command, every_ms: modules.probe.everyMs } : null,
    ...(modules.workspaces?.kind === "own" ? { workspace: { kind: "own", merge_check: modules.workspaces.mergeCheck, ...(modules.workspaces.handInCheck ? { hand_in_check: modules.workspaces.handInCheck } : {}), ...(modules.workspaces.mergeOn ? { merge_on: modules.workspaces.mergeOn } : {}) } } : {}),
  };
}

/** The environment a seat's own `sharednet` needs for the modules that act inside its container. */
export function seatEnvironment(modules: HarnessModules, seat = "", team: readonly Teammate[] = []): string[] {
  return [
    ...(modules.taskJudge !== "off" ? ["-e", `SHAREDNET_TASK_JUDGE=${modules.taskJudge}`] : []),
    ...(modules.messageSchema !== "free" ? ["-e", `SHAREDNET_MESSAGE_SCHEMA=${typeof modules.messageSchema === "string" ? modules.messageSchema : schemaForSeat(modules.messageSchema, seat, team)}`] : []),
    ...((modules.taskBoard ?? "off") !== "off" ? ["-e", `SHAREDNET_TASK_BOARD=${modules.taskBoard}`] : []),
    ...(modules.activityView === "board" ? ["-e", "SHAREDNET_ACTIVITY_VIEW=board"] : []),
  ];
}
