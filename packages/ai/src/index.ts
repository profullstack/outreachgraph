/**
 * `@outreachgraph/ai` — the only package that talks to a model (PRD §14, §20.7).
 *
 * Everything a model produces here passes deterministic gates before anyone
 * sees it. Nothing a model says decides a policy outcome, an identity merge,
 * or a score.
 */

export {
  extractClaims,
  failedChecks,
  findUnsupportedClaims,
  runChecks,
  similarityFingerprint,
  type CheckInput,
  type CheckReport,
  type GroundingContext,
} from './checks';

export {
  ClaudeModel,
  DEFAULT_MODEL,
  MissingApiKeyError,
  StubModel,
  type ClaudeModelOptions,
  type GenerateInput,
  type GenerateResult,
  type TextModel,
} from './model';

export {
  composeDraft,
  composeReply,
  type ComposeInput,
  type SiteAuditContext,
  type ComposeResult,
  type OfferingContext,
  type ProspectContext,
  type ReplyComposeInput,
  type ThreadMessage,
  type TriggerContext,
  type VoiceContext,
} from './composer';

export { draftForRecommendation, type DraftResult } from './draft';

export { draftReplyForRecommendation, type ReplyDraftResult } from './draft-reply';

export {
  classifyReplyWithModel,
  parseClassification,
  type ClassifyReplyInput,
} from './classify-reply';

export { draftProfile, type ProfileDraft, type ProfileDraftResult } from './profile';

export {
  discoverCompanies,
  normaliseDomain,
  type DiscoverOptions,
  type DiscoveredCompany,
  type DiscoveryResult,
} from './discover';

export {
  OpenAIModel,
  OpenAIApiError,
  MissingOpenAIKeyError,
  DEFAULT_OPENAI_MODEL,
  type OpenAIModelOptions,
} from './openai';

export {
  C0mputeModel,
  C0mputeApiError,
  DEFAULT_C0MPUTE_URL,
  readStream as readC0mputeStream,
  type C0mputeModelOptions,
} from './c0mpute';

export {
  GeminiModel,
  GeminiApiError,
  MissingGeminiKeyError,
  DEFAULT_GEMINI_MODEL,
  type GeminiModelOptions,
} from './gemini';

export {
  FallbackModel,
  isBudgetExhausted,
  isUnavailable,
  type FallbackAttempt,
  type FallbackEntry,
  type FallbackModelOptions,
} from './fallback';

export {
  answerGridCell,
  type GridAnswer,
  type GridAnswerInput,
  type GridAnswerStatus,
  type GridEvidence,
  type GridQuestion,
} from './grid';

export { expandTerm, mergeTerms, MAX_EXPANSIONS_PER_TERM, type ExpansionResult } from './synonyms';

export { judgeAsks, parseJudgements, type AskJudgeInput, type AskJudgement } from './judge-asks';
export { judgeSignals, parseSignalJudgements, type SignalJudgement } from './judge-signals';
export {
  draftLeadReply,
  fitReply,
  linkPolicyFor,
  stripLinks,
  type LinkPolicy,
  graphemeLength,
  replyLimitFor,
  intentFromJudgement,
  judgeLeads,
  parseLeadJudgements,
  parseMonitorSuggestion,
  suggestMonitor,
  suggestPainPhrases,
  cleanPainPhrases,
  type LeadBrand,
  type LeadJudgeInput,
  type LeadJudgement,
  type LeadReplyInput,
  type MonitorSuggestion,
} from './community-leads';
export {
  cleanPostText,
  draftLinkPosts,
  fitToNetwork,
  linkPostPrompt,
  parseLinkPosts,
  type LinkPage,
  type LinkPostBrand,
  type LinkPostDraft,
  type LinkPostRequest,
  type LinkPostResult,
  type LinkPostVoice,
} from './link-post';

export {
  draftContent,
  type ContentDraftInput,
  type ContentDraftResult,
  type ContentKind,
} from './content';

export {
  analyzeHooks,
  draftStudio,
  heuristicHook,
  HOOK_LABELS,
  HOOK_TYPES,
  isHookType,
  parseHookAnalyses,
  parseStudio,
  referenceDirection,
  renderImageCardSvg,
  wrapLines,
  type HookAnalysis,
  type HookInput,
  type HookType,
  type ImageCard,
  type RadarBrand,
  type Storyboard,
  type StoryboardScene,
  type StudioInput,
  type StudioResult,
} from './content-radar';
