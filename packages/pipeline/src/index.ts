/**
 * The prospecting pipeline and its background jobs.
 *
 * This lives in a package rather than an app because both the API (adding a
 * prospect on demand) and the server's background loop (scheduled work) run
 * the same chain. An app importing another app's source would make the
 * dependency direction a lie.
 */

export { runCrawlJob, type CrawlJobDeps, type CrawlJobResult } from './crawl';
export {
  intakeSocialPeople,
  normaliseSocialInput,
  profileUrlFor,
  type IntakeDeps,
  type IntakeInput,
  type IntakePerson,
  type IntakeResult,
  type SocialPersonInput,
} from './social-intake';
export { runOpenProfileJob, type OpenProfileDeps, type OpenProfileResult } from './openprofile';
export {
  regenerateRecommendations,
  type RegenerateInput,
  type RegenerateResult,
} from './regenerate';
export { runDiscoveryJob, type DiscoveryJobDeps, type DiscoveryJobResult } from './discovery';
export {
  runNichedbDiscoveryJob,
  nichedbDiscoveryStatus,
  stopNichedbDiscovery,
  firstDedupeKey as nichedbFirstDedupeKey,
  DEFAULT_COLLECTIONS as NICHEDB_DEFAULT_COLLECTIONS,
  DEFAULT_EVERY_MS as NICHEDB_DEFAULT_EVERY_MS,
  type NichedbDiscoveryDeps,
  type NichedbDiscoveryResult,
} from './nichedb-discovery';
export {
  runAutopilot,
  countActionsToday,
  countCampaignActionsToday,
  HoldLedger,
  holdLedger,
  heldSummary,
  describeHold,
  type AutopilotDeps,
  type AutopilotResult,
  type HeldGroup,
  type SentOutreach,
  type SkippedOutreach,
} from './autopilot';
export {
  sweepProfilePhotos,
  workspacesAwaitingPhotos,
  type PhotoSweepDeps,
  type PhotoSweepResult,
} from './photos';
export { reseedIdleCampaigns, type ReseedResult } from './reseed';
export {
  findEmail,
  finderConfidence,
  finderSpend,
  resetFinderPauses,
  scoreCandidate,
  PROMOTE_THRESHOLD,
  type FinderSlot,
  type FindEmailDeps,
  type FindEmailOutcome,
  type FindEmailResult,
} from './find-email';
export {
  archiveUnsendableEmailRecommendations,
  enqueueFindEmail,
  findEmailDedupeKey,
  sweepFindEmail,
  workspacesWithUnsendableEmailRecommendations,
  workspacesAwaitingEmailSearch,
  FIND_EMAIL_RETRY_MS,
  type FindEmailSweepResult,
  type UnsendableEmailArchiveResult,
} from './find-email-queue';
export {
  runListening,
  listeningCampaigns,
  campaignTerms,
  type ListenDeps,
  type ListenInput,
  type ListenResult,
} from './listen';
export {
  loadListeningTargets,
  saveListeningTargets,
  normaliseTargets,
  normaliseSubreddit,
  normaliseFeedUrl,
  LISTEN_SOURCE_SLUGS,
  NO_LISTENING,
  type ListeningTargets,
  type ListeningTargetsInput,
  type ListenSourceSlug,
} from './listening-targets';
export {
  connectEmailAccount,
  disconnectEmailAccount,
  emailAccountSummary,
  loadEmailCredentials,
  loadImapCredentials,
  mailerForSend,
  mailerForWorkspace,
  EmailAccountError,
  type EmailAccountInput,
  type EmailAccountSummary,
  type SendingMailbox,
} from './email-account';
export {
  assignSender,
  chooseSender,
  describeDeferral,
  evaluateSenderHealth,
  lastSenderFor,
  listSenders,
  loadPool,
  markSenderError,
  noteSendFailure,
  pickSender,
  poolCapacity,
  recordSenderBounce,
  removeSender,
  senderView,
  updateSender,
  SenderPoolError,
  type SenderAccount,
  type SenderPatch,
  type SenderSelection,
  type SenderView,
} from './sender-pool';
export {
  runWarmupInbox,
  runWarmupSends,
  setWarmupNetwork,
  warmupStats,
  type WarmupDeps,
  type WarmupStats,
} from './warmup-network';
export {
  detectMailbox,
  blacklistCheck,
  listMailboxes,
  mailboxDns,
  recordBlacklistCheck,
  sweepBlacklists,
  recordReplyCheck,
  MailboxDetectError,
  type DetectedMailbox,
  type MailboxesSummary,
  type MailboxView,
} from './mailboxes';
export {
  runEmailDelivery,
  scheduleEmailDelivery,
  type DeliverEmailJobDeps,
} from './email-delivery';
export { runCadences, type RunCadencesDeps } from './cadence-runner';
export {
  createRule,
  runRules,
  setRuleEnabled,
  signalEvent,
  type CreateRuleInput,
  type RunRulesResult,
} from './rules';
export {
  budgetStatus,
  planAccountFor,
  planFor,
  recordResearchUsage,
  usageFor,
  type BudgetStatus,
} from './metering';
export {
  creditsFor,
  grantCredits,
  organizationFor,
  settleProspectCredits,
  spendProspectCredit,
} from './credits';
export {
  finishContactImport,
  importContactChunk,
  startContactImport,
  type ChunkOptions,
  type ChunkResult,
  type StartImportInput,
  type StoredRow,
} from './contact-import';
export {
  DEFAULT_PDL_PER_DAY,
  DEFAULT_SEARCHES_PER_DAY,
  enrichLeads,
  enrichmentPausedUntil,
  enrichmentStatus,
  lookupsToday,
  resetEnrichmentPauses,
  workspacesAwaitingLeadEnrichment,
  type LeadEnrichDeps,
  type LeadEnrichInput,
  type LeadEnrichResult,
} from './lead-enrichment';
export {
  countScreenedHeld,
  holdReason,
  screenedLeads,
  screenHold,
  setScreenAllowed,
  type ScreenedLead,
} from './lead-screen';
export {
  enrichContact,
  sweepContactEnrichment,
  workspacesAwaitingEnrichment,
  type EnrichContactResult,
  type SweepResult,
} from './enrich-contact';
export {
  autoApproveInternal,
  workspacesWithInternalBacklog,
  AUTO_APPROVE_ACTOR,
  crawlDedupeKey,
  type AutoApproveResult,
} from './auto-approve';
export {
  createResearchGrid,
  runResearchGrid,
  readResearchGrid,
  MAX_GRID_CELLS,
  type CreateGridInput,
  type CreateGridResult,
  type GridRow,
  type RunGridDeps,
  type RunGridResult,
} from './research-grid';
export { expandCampaignTerms, EXPANSION_TTL_DAYS, type ExpandTermsDeps } from './term-expansion';
export {
  agentForWorkspace,
  blueskyAccountSummary,
  connectBlueskyAccount,
  disconnectBlueskyAccount,
  loadBlueskyCredentials,
  BlueskyAccountError,
  type BlueskyAccountSummary,
  type BlueskyCredentials,
  type ConnectBlueskyInput,
} from './bluesky-account';
export {
  deliverBlueskyAction,
  recordBlueskySent,
  type DeliverBlueskyDeps,
  type DeliverBlueskyInput,
  type DeliverBlueskyResult,
} from './outreach-bluesky';
export {
  advanceCadences,
  createCadence,
  setCadenceStatus,
  enrollInCadence,
  modeForDecision,
  stopEnrollment,
  type AdvanceCadencesDeps,
  type AdvanceResult,
  type DueEnrollment,
  type EnrollInput,
  type EnrollResult,
  type StepResolution,
  type CreateCadenceInput,
  type CreateCadenceResult,
} from './cadence';
export {
  trackLinksInBody,
  recordLinkClick,
  issueOpenPixel,
  recordEmailOpen,
  engagementFor,
  relationshipInputFrom,
  type TrackLinksInput,
  type TrackLinksResult,
  type RecordClickInput,
  type RecordClickResult,
  type EngagementFacts,
} from './engagement';
export {
  applyUnsubscribe,
  issueUnsubscribeToken,
  suppressAddress,
  unsubscribeUrl,
  type IssueUnsubscribeInput,
  type SuppressAddressInput,
  type UnsubscribeResult,
} from './unsubscribe';
export {
  queueTriage,
  readableMailboxes,
  receiveReplies,
  workspacesWithReadableMailbox,
  type ReceiveRepliesInput,
  type ReceiveRepliesResult,
} from './receive-email';
export {
  triageReply,
  bumpQuietThreads,
  type TriageDeps,
  type TriageInput,
  type TriageOutcome,
  type TriageResult,
} from './triage-reply';
export {
  deliverEmailAction,
  defaultEmailSubject,
  emailCardReadiness,
  PERSON_EMAIL_SQL,
  SHARED_INBOX_REFUSED,
  sharedInboxRefused,
  loadOutreachSettings,
  prepareOutgoingEmail,
  htmlTwin,
  pickEmailRecipient,
  recordEmailFailure,
  recordEmailSent,
  AUTOPILOT_ACTOR,
  type AuditActor,
  type DeliverEmailDeps,
  type DeliverEmailResult,
  type EmailRecipient,
} from './outreach-email';
export {
  loadNotifySettings,
  notifyAddress,
  sendDailyDigest,
  sendLeadAlerts,
  type NotifyDeps,
  type NotifySettings,
} from './notify';
export {
  recordDiscovered,
  recordStatus,
  type StatusChange,
  type StatusChangeResult,
} from './stages';
export {
  emitEvent,
  pruneWorkflowEvents,
  readEvents,
  workflowStatus,
  WORKFLOW_LEVELS,
  WORKFLOW_PHASES,
  type QueueSnapshot,
  type ReadEventsQuery,
  type SendingSnapshot,
  type WorkflowEvent,
  type WorkflowEventInput,
  type WorkflowLevel,
  type WorkflowPhase,
  type WorkflowStatus,
} from './events';
export {
  campaignFunnel,
  leadTimeline,
  workspaceAnalytics,
  type FunnelQuery,
  type LeadTimeline,
  type WorkspaceAnalytics,
} from './analytics';
export {
  runPipeline,
  runPipelineForCandidate,
  type CandidateOrigin,
  type PipelineOptions,
  type PipelineResult,
} from './pipeline';
export {
  expireSignals,
  markSourceUnavailable,
  processDeletion,
  rescoreProspect,
  JOB_KINDS,
  type JobKind,
  type JobResult,
} from './jobs';
export {
  batchStatus,
  claimNext,
  completeJob,
  drainQueue,
  enqueue,
  failJob,
  queueDepth,
  reclaimStalled,
  JOB_STATUSES,
  type BatchItem,
  type BatchStatus,
  type DrainOptions,
  type DrainSummary,
  type EnqueueInput,
  type EnqueueResult,
  type JobHandler,
  type JobStatus,
  type OutageCheck,
  type QueuedJob,
} from './queue';

export {
  candidatesForPerson,
  confirmCandidate,
  knownPatternsForDomain,
  proposeAddresses,
  rejectCandidate,
  type DecisionInput,
  type EnrichCandidateRow,
  type ProposeResult,
} from './enrich';

export {
  domainMatchKey,
  emailMatchKey,
  matchKeysForPerson,
  normaliseDomain,
  peopleMatchingKeys,
} from './suppression-keys';
export {
  applyProjectBudget,
  applyProjectBudgets,
  campaignBudgetFrom,
  readBudgetJson,
  setCampaignDailyBudget,
  type ApplyResult,
  type CampaignBudget,
} from './project-budgets';

export {
  completeXConnect,
  connectXSession,
  disconnectXAccount,
  startXConnect,
  xAccountSummary,
  xClientForWorkspace,
  xCredentialsForWorkspace,
  XAccountError,
  type XAccountSummary,
  type XCredentialDeps,
  type XCredentials,
} from './x-account';
export { deliverXAction, type DeliverXInput, type DeliverXResult } from './outreach-x';
export {
  connectLinkedInSession,
  disconnectLinkedInSession,
  linkedInAccountSummary,
  linkedInSessionForWorkspace,
  LinkedInAccountError,
  type LinkedInAccountSummary,
} from './linkedin-account';
export { deliverLinkedInAction, type DeliverLinkedInResult } from './outreach-linkedin';
export {
  createWebhookEndpoint,
  deleteWebhookEndpoint,
  emitWebhookEvent,
  eventPerson,
  listWebhookDeliveries,
  listWebhookEndpoints,
  createWebhookHub,
  legacyHeaders,
  registerWebhookHub,
  rotateWebhookSecret,
  sendTestEvent,
  urlHint,
  webhookTransport,
  WebhookError,
  CRM_SYNC_MAX_ATTEMPTS,
  MAX_WEBHOOK_ENDPOINTS,
  WEBHOOK_SOURCE,
  type EmitResult,
  type UrlCheckOptions,
  type WebhookHubOptions,
  type WebhookDeliverySummary,
  type WebhookEndpointSummary,
} from './webhooks';
export {
  connectCrm,
  crmNoteFor,
  crmStatus,
  disconnectCrm,
  runCrmSync,
  CrmAccountError,
  type CrmClientFactory,
  type CrmConnectionSummary,
  type CrmSyncDeps,
  type CrmSyncResult,
} from './crm-sync';
export {
  capGroupFor,
  capsFor,
  isPacedNetwork,
  LINKEDIN_ACTION_CAPS,
  PACING,
  runSocialDelivery,
  scheduleSocialDelivery,
  type CapGroup,
  type PacedNetwork,
} from './social-delivery';
export {
  checkLinkedInAcceptances,
  recordInvitationSent,
  recordObservedStatus,
  workspacesWithLinkedInSession,
  type AcceptanceCheckResult,
} from './linkedin-connections';
export { resolveStepCondition, type ConditionVerdict } from './cadence-conditions';
export {
  deleteAudienceWatch,
  dueAudienceWatches,
  getAudienceWatch,
  listAudienceWatches,
  recordEngagements,
  runAudienceWatch,
  saveAudienceWatch,
  sweepAudienceWatches,
  workspacesWithAudienceWatches,
  type AudienceWatch,
  type RecordResult,
  type RunWatchDeps,
  type RunWatchResult,
  type SaveWatchInput,
  type AudienceSweepResult,
} from './audience';
export { audienceReaderFor, type AudienceReaderDeps } from './audience-readers';
export {
  AUTO_PROMOTE_SCORE,
  deleteJobPost,
  enqueueResolve,
  getJobPost,
  listJobPosts,
  promoteJobPostContact,
  resolveJobPost,
  saveJobPosts,
  searchJobPosts,
  updateJobPost,
  type JobPost,
  type JobPostContact,
  type PromoteResult,
  type ResolveJobPostDeps,
  type ResolveJobPostResult,
  type SearchJobPostsResult,
} from './job-posts';
export {
  CONTACT_EMAIL_SQL,
  isNonBuyerDesk,
  isWellFormed,
  nonBuyerDeskSql,
  ownDomains,
  refuseRecipient,
} from './recipient-guard';
export {
  briefFor,
  cleanSubs,
  getIdea,
  getIdeaScan,
  listIdeas,
  recordHandoff,
  saveIdeaScan,
  scanIdeas,
  updateIdea,
  workspacesDueForIdeaScan,
  IDEA_STATUSES,
  type IdeaAsk,
  type IdeaScanDeps,
  type IdeaScanResult,
  type IdeaScanSettings,
  type IdeaStatus,
  type IdeaSummary,
} from './ideas';
export {
  buildLeadSources,
  cleanKeywords,
  cleanSources,
  cleanSubreddits,
  createLeadMonitor,
  deleteLeadMonitor,
  draftCommunityLeadReply,
  generatePainPhrases,
  matchPainPhrase,
  PAIN_BONUS,
  PAIN_INTENT,
  getCommunityLead,
  getLeadMonitor,
  listCommunityLeads,
  listLeadMonitors,
  monitorsDueForScan,
  scanLeadMonitor,
  sendCommunityLeadDigest,
  updateCommunityLead,
  updateLeadMonitor,
  workspacesWithLeadDigests,
  LEAD_SOURCES,
  LEAD_STATUSES,
  MIN_SCAN_MINUTES,
  MonitorInputError,
  NoModelError,
  type CommunityLead,
  type LeadDigestDeps,
  type LeadMonitor,
  type LeadQuery,
  type LeadScanDeps,
  type LeadScanResult,
  type LeadSource,
  type LeadSourceOptions,
  type LeadStatus,
  type MonitorInput,
} from './community-leads';
export {
  computeCampaignHubs,
  getCampaignHubs,
  rankHubs,
  CampaignNotFoundError,
  type CampaignHub,
  type CampaignHubs,
  type HubOptions,
} from './campaign-hubs';
export {
  applyCampaignBounceGate,
  campaignBounceState,
  listHealthReport,
  markAddressBounced,
  readVerification,
  recordVerification,
  resumeCampaign,
  verifyAddress,
  type CampaignBounceState,
  type ListHealthReport,
  type VerifyOutcome,
} from './list-quality';
export {
  campaignAccounts,
  companyHeldBy,
  describeCompanyHold,
  type Account,
  type AccountContact,
  type CompanyBusy,
} from './account-expansion';
export {
  abResults,
  latestWinningIntent,
  promoteAbWinners,
  variantStats,
  type AbResultRow,
  type PromotedWinner,
  type VariantRow,
} from './ab-winners';
export {
  plannerOverview,
  plannerYear,
  runPlanner,
  segmentPeople,
  setPlannerEnabled,
  type LaunchedPlay,
  type PlannerOverview,
} from './planner';
export {
  recentListSourceItems,
  scanListSources,
  type ListSourceDeps,
  type ListSourceItemView,
  type ListSourceScan,
} from './list-sources';
export {
  blueskyAutopilotEnabled,
  resetBlueskyAutopilotPauses,
  runBlueskyAutopilot,
  DAILY_CAPS as BLUESKY_AUTOPILOT_CAPS,
  type BlueskyAutopilotDeps,
  type BlueskyAutopilotResult,
} from './bluesky-autopilot';
export * from './lead-sources';

export {
  auditCompanySite,
  auditDomain,
  queueSiteAudit,
  queueSiteAudits,
  runSiteAuditJob,
  runSiteAuditRound,
  siteAuditFor,
  siteAuditStats,
  staleSiteAuditTargets,
  MAX_ATTEMPTS as SITE_AUDIT_MAX_ATTEMPTS,
  REAUDIT_AFTER_DAYS,
  type SiteAuditRoundSummary,
  type SiteAuditStats,
  type SiteAuditTarget,
  type StoredSiteAudit,
} from './site-audits';
export {
  refreshStaleCompanies,
  type CompanyRefreshOptions,
  type CompanyRefreshResult,
} from './company-refresh';
export * from './workflow-runner';
export { isSuppressed } from './cadence-runner';
export {
  buildLaunchSources,
  findLaunches,
  intakeLaunches,
  LAUNCH_WORDING,
  publishedEmail,
  resolveMaker,
  type FoundLaunches,
  type LaunchIntakeResult,
  type LaunchRadarOptions,
  type Maker,
  type MakerDeps,
} from './launch-radar';
export {
  DEFAULT_DOMAIN_LOOKUPS,
  intakeJobFeeds,
  nameFromAddress,
  readJobFeeds,
  type JobFeedIntakeDeps,
  type JobFeedIntakeInput,
  type JobFeedIntakeResult,
} from './job-feeds';
export {
  campaignCompanyCap,
  COMPANY_CAP_REASON,
  enforceCompanyCap,
  excludedByCompanyCap,
  type CompanyCapResult,
} from './company-cap';
export { cardReachableMembers } from './campaign-cards';
export {
  loadWorkspaceSeal,
  saveWorkspaceSeal,
  migrateWorkspaceSecrets,
  unmigratedCredentialCount,
  workspaceLocked,
  resealRow as resealCredentialRow,
  type MigrationReport,
} from './workspace-keys';
export {
  brandFromHtml,
  normalizeSiteUrl,
  previewBuyerConversations,
  recentPublicConversations,
  PreviewInputError,
  type BuyerPreview,
  type BuyerPreviewDeps,
  type PreviewConversation,
  type RecentConversation,
} from './buyer-preview';
export {
  attributionSummary,
  conversionsForLeads,
  leadRef,
  parseLeadRef,
  pixelScript,
  recordLeadConversion,
  tagReplyLinks,
  visitorKey,
  CONVERSION_EVENTS,
  type AttributionSummary,
  type ConversionEvent,
  type ConversionInput,
  type ConversionOutcome,
  type LeadConversionCounts,
} from './reply-attribution';
export {
  autoDraftLeadReplies,
  needsRetune,
  provisionLeadMonitors,
  retuneLeadMonitors,
  unmatchable,
  type LeadAutopilotDeps,
} from './buyer-leads-autopilot';
