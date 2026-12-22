// The public types (`types/nadi.d.ts`) and the code agree: compiled by `npm run check`, never run. Each check goes both
// ways: the real type fits the public one, and the public one promises nothing the real one lacks. An error names the
// member that differs. `pocket` has no types in the code: `extension-ui.test.ts` compares its members.
import type {
    CommandContext as RealCommandContext,
    CommandResult as RealCommandResult,
    ConversationWebRequest as RealConversationWebRequest,
    HumanLinkedSession as RealHumanLinkedSession,
    HumanLinkedSessions as RealHumanLinkedSessions,
    ExtensionCommand,
    ExtensionModule,
    ExtensionWeb,
    LinkedSession as RealLinkedSession,
    NadiHost,
    WebRequest as RealWebRequest,
} from "../src/server/extension-runtime/host.ts";
import type {
    Command,
    CommandContext,
    CommandResult,
    ConversationWebRequest,
    HumanLinkedSession,
    HumanLinkedSessions,
    Host,
    LinkedSession,
    Module,
    Web,
    WebRequest,
} from "../types/nadi.d.ts";

/**
 * The host's members that only built-in modules use: not public, so not in the types. A new host member goes in the
 * types (with `@since`) or here.
 */
type Internal =
    | "sessionTools"
    | "titles"
    | "gallery"
    | "mcp"
    | "watches"
    | "repoWatches"
    | "approvals"
    | "guard"
    | "schedules"
    | "automation"
    | "goals"
    | "background"
    | "browsers"
    | "useComputerTool"
    | "computerSharedFolder"
    | "codemodeSandbox"
    | "deferredTools"
    | "limit"
    | "memory"
    | "onHost"
    | "cwdOf"
    | "promptWorkspace"
    | "sharedPromptCache"
    | "computerResources"
    | "selectedSkills"
    | "setPreloadedSkills"
    | "skillFolders"
    | "skillFolderSources"
    | "botOf"
    | "isSubagent"
    | "agentFiles"
    | "toolsAllowed"
    | "toolCheck"
    | "recheckToolEffect"
    | "deriveTools"
    | "completeIsolated"
    | "isolatedModelProblem"
    | "isDirectOwnerTurn"
    | "isDirectOwnerModelTurn"
    | "turnCapability"
    | "antigravityBudget"
    | "isVerifiedOwnerWork"
    | "ownerEvalActor"
    | "ownerDefaultConversationId"
    | "registerConversationEnv"
    | "hasConversationEnv"
    | "inheritConversationEnv"
    | "computerDocker"
    | "ownerAgentFiles"
    | "ownerFunctionModels"
    | "captureTrialRuntime"
    | "trialRuntime"
    | "installedDeferredTools"
    | "trialProfile"
    | "trialHidden"
    | "trialMedia"
    | "trialToolView"
    | "trialBotContext"
    | "trialVisionHook"
    | "ownerAgentFileTools"
    | "ownerGuardedAgentFileModel"
    | "hasExtension"
    | "mcpEval"
    | "inspectToolSearch"
    | "inspectTurnTools"
    | "whenReady"
    | "evalCommit"
    | "isPausedAll"
    | "onResumeAll"
    | "requestFor"
    | "authorizeFeedbackTurn"
    | "externalHistory"
    | "recentConversationEntries"
    | "canReadVisionOnHost"
    | "isPrivateOwnerAutomationTurn"
    | "analyzeImage"
    | "makeImage"
    | "classify"
    | "conversationUpload"
    | "uploadLineage"
    | "transcription"
    | "samskara"
    | "isLinkedSession"
    | "requesterIsOwner"
    | "admitDelegatedWake"
    | "checkWorkConflict"
    | "helperOrigin"
    | "helperRoute"
    | "promptHome"
    | "secrets"
    | "sessionCleanup"
    | "computerApps"
    | "essentialsSummary"
    | "selfSubagent"
    | "bindSelfWorker"
    | "team"
    | "registerQuickEngine"
    | "escalationRoute";

type PublicHost = Pick<NadiHost, keyof Host>;

export const host = (real: PublicHost): Host => real;
export const hostBack = (types: Host): PublicHost => types;
/** A member of the real host that is neither public nor internal. */
export const hostMembers = (member: Exclude<keyof NadiHost, keyof Host | Internal>): never =>
    member;

export const web = (real: ExtensionWeb): Web => real;
export const webBack = (types: Web): ExtensionWeb => types;
export const webMembers = (member: Exclude<keyof ExtensionWeb, keyof Web>): never => member;

export const context = (real: RealCommandContext): CommandContext => real;
export const contextBack = (types: CommandContext): RealCommandContext => types;
export const contextMembers = (
    member: Exclude<keyof RealCommandContext, keyof CommandContext>,
): never => member;

// Methods compare their parameters both ways, so the shapes they take are checked here on their own.
export const request = (real: RealWebRequest): WebRequest => real;
export const requestBack = (types: WebRequest): RealWebRequest => types;
export const conversationRequest = (real: RealConversationWebRequest): ConversationWebRequest =>
    real;
export const conversationRequestBack = (
    types: ConversationWebRequest,
): RealConversationWebRequest => types;
export const humanLinked = (real: RealHumanLinkedSession): HumanLinkedSession => real;
export const humanLinkedBack = (types: HumanLinkedSession): RealHumanLinkedSession => types;
export const humanLinks = (real: RealHumanLinkedSessions): HumanLinkedSessions => real;
export const humanLinksBack = (types: HumanLinkedSessions): RealHumanLinkedSessions => types;
export const command = (real: ExtensionCommand): Command => real;
export const commandBack = (types: Command): ExtensionCommand => types;
export const result = (real: RealCommandResult): CommandResult => real;
export const resultBack = (types: CommandResult): RealCommandResult => types;
export const linked = (real: RealLinkedSession): LinkedSession => real;
export const linkedBack = (types: LinkedSession): RealLinkedSession => types;

/** A module written against the public types is one the loader takes. */
export const module = (types: Module): ExtensionModule => types;
