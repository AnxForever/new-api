package router

import (
	"net/http"

	"github.com/QuantumNous/new-api/controller"
	"github.com/QuantumNous/new-api/middleware"
	"github.com/QuantumNous/new-api/service/authz"

	// Import oauth package to register providers via init()
	_ "github.com/QuantumNous/new-api/oauth"

	"github.com/gin-contrib/gzip"
	"github.com/gin-gonic/gin"
)

func SetApiRouter(router *gin.Engine) {
	apiRouter := router.Group("/api")
	apiRouter.Use(middleware.RouteTag("api"))
	apiRouter.Use(gzip.Gzip(gzip.DefaultCompression))
	apiRouter.Use(middleware.AccessTokenAudit())
	apiRouter.Use(middleware.BodyStorageCleanup()) // 清理请求体存储
	apiRouter.Use(middleware.GlobalAPIRateLimit())
	anonymousRequestBodyLimit := middleware.AnonymousRequestBodyLimit()
	{
		apiRouter.GET("/setup", controller.GetSetup)
		apiRouter.POST("/setup", anonymousRequestBodyLimit, controller.PostSetup)
		apiRouter.GET("/status", controller.GetStatus)
		apiRouter.GET("/uptime/status", controller.GetUptimeKumaStatus)
		apiRouter.GET("/models", middleware.UserAuth(), controller.DashboardListModels)
		apiRouter.GET("/status/test", middleware.AdminAuth(), controller.TestStatus)
		apiRouter.GET("/notice", controller.GetNotice)
		apiRouter.GET("/user-agreement", controller.GetUserAgreement)
		apiRouter.GET("/privacy-policy", controller.GetPrivacyPolicy)
		apiRouter.GET("/about", controller.GetAbout)
		//apiRouter.GET("/midjourney", controller.GetMidjourney)
		apiRouter.GET("/home_page_content", controller.GetHomePageContent)
		// Public, capability-URL access to a shared speech clip. The owner can
		// revoke it from the studio at any time.
		apiRouter.GET("/voice/share/:token/audio", controller.GetSharedVoiceAudio)
		apiRouter.GET("/pricing", middleware.HeaderNavModuleAuth("pricing"), controller.GetPricing)
		perfMetricsRoute := apiRouter.Group("/perf-metrics")
		perfMetricsRoute.Use(middleware.HeaderNavModulePublicOrUserAuth("pricing"))
		{
			perfMetricsRoute.GET("/summary", controller.GetPerfMetricsSummary)
			perfMetricsRoute.GET("", controller.GetPerfMetrics)
		}
		apiRouter.GET("/rankings", middleware.HeaderNavModuleAuth("rankings"), controller.GetRankings)
		apiRouter.GET("/model_health", middleware.HeaderNavModuleAuth("modelHealth"), controller.GetPublicModelHealth)
		apiRouter.GET("/verification", middleware.EmailVerificationRateLimit(), middleware.TurnstileCheck(), controller.SendEmailVerification)
		apiRouter.GET("/reset_password", middleware.DisableCache(), middleware.CriticalRateLimit(), middleware.EmailVerificationRateLimit(), middleware.TurnstileCheck(), controller.SendPasswordResetEmail)
		apiRouter.POST("/user/reset", middleware.DisableCache(), middleware.CriticalRateLimit(), anonymousRequestBodyLimit, controller.ResetPassword)
		// OAuth routes - specific routes must come before :provider wildcard
		apiRouter.POST("/oauth/state", middleware.CriticalRateLimit(), middleware.DisableCache(), middleware.TryUserAuth(), anonymousRequestBodyLimit, controller.GenerateOAuthCode)
		apiRouter.POST("/oauth/email/bind/start", middleware.UserAuth(), middleware.CriticalRateLimit(), middleware.UserCriticalRateLimit("account-security"), middleware.EmailVerificationRateLimit(), middleware.DisableCache(), controller.EmailBindStart)
		apiRouter.POST("/oauth/email/bind/resend", middleware.UserAuth(), middleware.CriticalRateLimit(), middleware.UserCriticalRateLimit("account-security"), middleware.EmailVerificationRateLimit(), middleware.DisableCache(), controller.EmailBindResend)
		apiRouter.POST("/oauth/email/bind", middleware.UserAuth(), middleware.CriticalRateLimit(), middleware.UserCriticalRateLimit("account-security"), middleware.DisableCache(), controller.EmailBind)
		// WeChat uses its existing authorization-code service.
		apiRouter.GET("/oauth/wechat", middleware.CriticalRateLimit(), middleware.DisableCache(), controller.WeChatAuth)
		apiRouter.POST("/oauth/wechat/bind", middleware.UserAuth(), middleware.CriticalRateLimit(), controller.WeChatBind)
		apiRouter.GET("/oauth/telegram/login", middleware.CriticalRateLimit(), middleware.DisableCache(), controller.TelegramLegacyAuth)
		apiRouter.POST("/oauth/telegram/bind/start", middleware.UserAuth(), middleware.CriticalRateLimit(), middleware.DisableCache(), controller.TelegramLegacyAuth)
		apiRouter.GET("/oauth/telegram/bind/:flow_token", middleware.CriticalRateLimit(), middleware.DisableCache(), controller.TelegramLegacyAuth)
		// Standard OAuth providers (GitHub, Discord, OIDC, LinuxDO, Telegram) - unified route
		apiRouter.GET("/oauth/:provider", middleware.CriticalRateLimit(), middleware.DisableCache(), middleware.TryUserAuth(), controller.HandleOAuth)
		apiRouter.GET("/ratio_config", middleware.CriticalRateLimit(), controller.GetRatioConfig)

		apiRouter.POST("/stripe/webhook", anonymousRequestBodyLimit, controller.StripeWebhook)
		apiRouter.POST("/creem/webhook", anonymousRequestBodyLimit, controller.CreemWebhook)
		apiRouter.POST("/waffo/webhook", anonymousRequestBodyLimit, controller.WaffoWebhook)
		// :env separates test vs prod URLs so the operator can register each
		// in Pancake's matching webhook slot; handler enforces env match.
		apiRouter.POST("/waffo-pancake/webhook/:env", anonymousRequestBodyLimit, controller.WaffoPancakeWebhook)

		// Universal secure verification routes
		apiRouter.GET("/verify/methods", middleware.UserAuth(), middleware.DisableCache(), controller.GetVerificationMethods)
		apiRouter.POST("/verify", middleware.UserAuth(), middleware.CriticalRateLimit(), middleware.UserCriticalRateLimit("security-verification"), middleware.DisableCache(), controller.UniversalVerify)

		userRoute := apiRouter.Group("/user")
		{
			userRoute.POST("/auth/refresh", middleware.SessionCookieOriginGuard(), middleware.CriticalRateLimit(), middleware.DisableCache(), controller.RefreshAuth)
			userRoute.POST("/auth/logout", middleware.SessionCookieOriginGuard(), middleware.CriticalRateLimit(), middleware.DisableCache(), controller.AuthLogout)
			userRoute.POST("/register", middleware.CriticalRateLimit(), anonymousRequestBodyLimit, middleware.TurnstileCheck(), controller.Register)
			userRoute.GET("/login/encryption-key", middleware.DisableCache(), controller.GetPasswordEncryptionKey)
			userRoute.POST("/login", middleware.CriticalRateLimit(), middleware.DisableCache(), anonymousRequestBodyLimit, middleware.TurnstileCheck(), controller.Login)
			userRoute.POST("/login/2fa", middleware.CriticalRateLimit(), middleware.DisableCache(), anonymousRequestBodyLimit, controller.Verify2FALogin)
			userRoute.POST("/login/verify", middleware.CriticalRateLimit(), middleware.DisableCache(), anonymousRequestBodyLimit, controller.VerifyLogin)
			userRoute.POST("/login/passkey/begin", middleware.CriticalRateLimit(), middleware.DisableCache(), anonymousRequestBodyLimit, controller.LoginPasskeyBegin)
			userRoute.POST("/login/passkey/finish", middleware.CriticalRateLimit(), middleware.DisableCache(), anonymousRequestBodyLimit, controller.LoginPasskeyFinish)
			userRoute.POST("/passkey/login/begin", middleware.CriticalRateLimit(), middleware.DisableCache(), anonymousRequestBodyLimit, controller.PasskeyLoginBegin)
			userRoute.POST("/passkey/login/finish", middleware.CriticalRateLimit(), middleware.DisableCache(), anonymousRequestBodyLimit, controller.PasskeyLoginFinish)
			//userRoute.POST("/tokenlog", middleware.CriticalRateLimit(), controller.TokenLog)
			userRoute.POST("/epay/notify", anonymousRequestBodyLimit, controller.EpayNotify)
			userRoute.GET("/epay/notify", controller.EpayNotify)
			userRoute.GET("/groups", controller.GetUserGroups)

			selfRoute := userRoute.Group("/")
			selfRoute.Use(middleware.DisableCache(), middleware.UserAuth())
			{
				selfRoute.GET("/sessions", middleware.DisableCache(), controller.GetLoginSessions)
				selfRoute.DELETE("/sessions/:sid", middleware.DisableCache(), controller.DeleteLoginSession)
				selfRoute.POST("/sessions/revoke-others", middleware.DisableCache(), controller.RevokeOtherLoginSessions)
				selfRoute.GET("/self/groups", controller.GetUserGroups)
				selfRoute.GET("/self", controller.GetSelf)
				selfRoute.GET("/models", controller.GetUserModels)
				// Voice-cloning management for the playground. Listing and
				// cloning require a real user session; the adapter keeps the
				// upstream key.
				// Saved speech clips for the playground voice studio. Audio is
				// stored outside the database and streamed by the two GET routes.
				selfRoute.GET("/voice-generations", controller.ListVoiceGenerations)
				selfRoute.POST("/voice-generations", controller.CreateVoiceGeneration)
				selfRoute.GET("/voice-generations/:id/audio", controller.GetVoiceGenerationAudio)
				selfRoute.DELETE("/voice-generations/:id", controller.DeleteVoiceGeneration)
				selfRoute.POST("/voice-generations/:id/share", controller.ShareVoiceGeneration)
				selfRoute.DELETE("/voice-generations/:id/share", controller.UnshareVoiceGeneration)
				selfRoute.GET("/voices", controller.GetUserVoices)
				selfRoute.GET("/voices/library", controller.GetUserVoiceLibrary)
				selfRoute.GET("/voices/preview", controller.GetUserVoicePreview)
				// Read-only document: names the presets, reverb spaces and noise
				// beds the official speech route can reference in audio_effects.
				selfRoute.GET("/voices/audio-effects/catalog", controller.GetOfficialAudioEffectsCatalog)
				// User-accessible billed official utilities (rate-limited + pre-consumed).
				selfRoute.POST("/voices/isolate", middleware.UserCriticalRateLimit("voice-isolate"), controller.CreateUserAudioIsolation)
				selfRoute.POST("/voices/sound-effects", middleware.UserCriticalRateLimit("voice-sfx"), controller.CreateUserSoundEffect)
				selfRoute.POST("/voices/music", middleware.UserCriticalRateLimit("voice-music"), controller.CreateUserMusic)
				selfRoute.POST("/voices/music/plan", middleware.UserCriticalRateLimit("voice-music"), controller.CreateUserMusicPlan)
				selfRoute.POST("/voices/music/stem-separation", middleware.UserCriticalRateLimit("voice-music"), controller.CreateUserStemSeparation)
				selfRoute.POST("/voices/clone", middleware.UserCriticalRateLimit("voice-clone"), controller.CloneUserVoice)
				// One-sentence voice design: previews from a description, then
				// save the chosen take as an official voice the caller owns.
				selfRoute.POST("/voices/design/previews", middleware.UserCriticalRateLimit("voice-design"), controller.PreviewUserDesignVoice)
				selfRoute.POST("/voices/design/remixes", middleware.UserCriticalRateLimit("voice-design"), controller.PreviewUserRemixVoice)
				selfRoute.POST("/voices/design", middleware.UserCriticalRateLimit("voice-clone-official"), controller.CreateUserDesignVoice)
				// Rebuilds a standard clone on the official account from a
				// sample the voice itself speaks; spends an official slot and
				// one of the monthly creates, like any official clone.
				selfRoute.POST("/voices/:id/promote-official", middleware.UserCriticalRateLimit("voice-clone-official"), controller.PromoteUserVoiceToOfficial)
				selfRoute.POST("/voices/official", middleware.UserCriticalRateLimit("voice-clone-official"), controller.CreateOfficialUserVoice)
				selfRoute.GET("/voices/official/quota", controller.GetOfficialCloneQuota)
				selfRoute.DELETE("/voices/:id", controller.DeleteUserVoice)
				selfRoute.POST("/voices/:id/visibility", controller.UpdateUserVoiceVisibility)
				selfRoute.POST("/voices/:id/retry", controller.RetryUserVoice)
				selfRoute.POST("/voices/:id/restore", middleware.UserCriticalRateLimit("voice-clone-official"), controller.RestoreUserVoice)
				selfRoute.POST("/voices/:id/rename", middleware.UserCriticalRateLimit("voice-rename"), controller.RenameUserVoice)
				selfRoute.POST("/voices/:id/stow", middleware.UserCriticalRateLimit("voice-stow"), controller.StowUserVoice)
				// Pronunciation dictionaries are saved on the shared official
				// account but owned by one site user; only 语音-官方 can use them.
				selfRoute.GET("/pronunciation-dictionaries", controller.ListPronunciationDictionaries)
				selfRoute.POST("/pronunciation-dictionaries", middleware.UserCriticalRateLimit("voice-dict"), controller.CreatePronunciationDictionary)
				selfRoute.POST("/pronunciation-dictionaries/:id/rules", middleware.UserCriticalRateLimit("voice-dict"), controller.UpdatePronunciationDictionary)
				selfRoute.DELETE("/pronunciation-dictionaries/:id", controller.DeletePronunciationDictionary)
				// Saved "how this character sounds" presets. The relay attaches
				// the default profile when a speech request carries no tuning of
				// its own, so chat clients keep their settings across devices.
				selfRoute.GET("/voice-profiles", controller.ListVoiceProfiles)
				selfRoute.POST("/voice-profiles", controller.CreateVoiceProfile)
				selfRoute.PUT("/voice-profiles/:id", controller.UpdateVoiceProfile)
				selfRoute.DELETE("/voice-profiles/:id", controller.DeleteVoiceProfile)
				// Character bindings let a client send a character name as the
				// voice; the relay swaps in the bound voice and its tuning.
				selfRoute.GET("/voice-characters", controller.ListVoiceCharacters)
				selfRoute.POST("/voice-characters", controller.SaveVoiceCharacter)
				selfRoute.DELETE("/voice-characters/:id", controller.DeleteVoiceCharacter)
				// Voice packages: bought alone or split by up to three people,
				// who share the characters and the clone slots.
				voicePackage := selfRoute.Group("/voice-package")
				voicePackage.Use(middleware.VoicePackageWorkbench())
				{
					voicePackage.GET("", controller.GetVoicePackage)
					voicePackage.POST("/teams", middleware.UserCriticalRateLimit("voice-package"), controller.CreateVoicePackageTeam)
					voicePackage.GET("/join/:code", controller.PreviewVoicePackageTeam)
					voicePackage.POST("/join/:code", middleware.UserCriticalRateLimit("voice-package"), controller.JoinVoicePackageTeam)
					voicePackage.POST("/teams/:id/solo", middleware.UserCriticalRateLimit("voice-package"), controller.UpgradeVoicePackageTeam)
					voicePackage.POST("/teams/:id/renew", middleware.UserCriticalRateLimit("voice-package"), middleware.SessionCookieOriginGuard(), controller.RenewVoicePackageTeam)
					voicePackage.POST("/teams/:id/cancel", middleware.UserCriticalRateLimit("voice-package"), middleware.SessionCookieOriginGuard(), controller.CancelVoicePackageTeam)
					voicePackage.POST("/teams/:id/invite", middleware.UserCriticalRateLimit("voice-package"), middleware.SessionCookieOriginGuard(), controller.InviteVoiceTeamMember)
					voicePackage.GET("/keys", controller.ListVoicePackageKeys)
					voicePackage.POST("/keys", middleware.SessionCookieOriginGuard(), controller.CreateVoicePackageKey)
					voicePackage.DELETE("/keys/:id", middleware.SessionCookieOriginGuard(), controller.RevokeVoicePackageKey)
				}
				// Advanced upstream speech tools. Every task belongs to the
				// shared provider account, so these stay admin-only until
				// pricing and per-user ownership exist.
				voiceTools := selfRoute.Group("/voice-tools")
				voiceTools.Use(middleware.AdminAuth())
				{
					voiceTools.GET("/history", controller.GetVoiceToolHistory)
					voiceTools.GET("/history/:id", controller.GetVoiceToolTask)
					voiceTools.GET("/history/:id/:file", controller.GetVoiceToolTaskFile)
					voiceTools.POST("/history/:id/retry", controller.RetryVoiceToolTask)
					voiceTools.DELETE("/history/:id", controller.DeleteVoiceToolTask)
					voiceTools.GET("/languages", controller.GetVoiceToolLanguages)
					voiceTools.GET("/models", controller.GetVoiceToolModels)
					voiceTools.POST("/dialogue", controller.CreateVoiceDialogue)
					voiceTools.POST("/stt", controller.CreateVoiceTranscription)
					voiceTools.POST("/dubbing/upload/init", controller.InitVoiceDubbingUpload)
					voiceTools.POST("/dubbing/upload/chunk", controller.UploadVoiceDubbingChunk)
					voiceTools.POST("/dubbing/upload/complete", controller.CompleteVoiceDubbingUpload)
					voiceTools.POST("/changer", controller.CreateVoiceChanger)
					// Official generative audio. These spend the shared
					// official account's credits, so they stay admin-only.
					voiceTools.POST("/sound-effects", controller.CreateOfficialSoundEffect)
					voiceTools.POST("/music", controller.CreateOfficialMusic)
					voiceTools.POST("/voice-design/previews", controller.CreateOfficialVoiceDesignPreviews)
					voiceTools.POST("/voice-design/voices", controller.CreateOfficialVoiceFromDesign)
					// Upload-only official tools. The reseller answers 405 for
					// them, so the adapter sends them straight to the official
					// account.
					voiceTools.POST("/audio-isolation", controller.CreateOfficialAudioIsolation)
					voiceTools.POST("/alignment", controller.CreateOfficialForcedAlignment)
					voiceTools.POST("/content-provenance/watermark", controller.CreateOfficialWatermarkCheck)
					voiceTools.GET("/audio-effects/catalog", controller.GetOfficialAudioEffectsCatalog)
					// Mints a single-use Scribe token; the browser connects to
					// the official realtime socket directly with it.
					voiceTools.POST("/realtime-stt-token", controller.CreateOfficialRealtimeToken)
					// Curated community voices. Adding one spends an account
					// voice slot, so only an admin decides what enters the pool.
					voiceTools.GET("/library", controller.GetVoiceLibraryPool)
					voiceTools.GET("/library/search", controller.SearchVoiceLibrary)
					voiceTools.POST("/library", controller.AddVoiceLibraryItem)
					voiceTools.DELETE("/library/:id", controller.RemoveVoiceLibraryItem)
					// Who holds official clone slots. Slots and monthly edits
					// are shared by every user, so the operator needs this
					// before users start hitting slots_full.
					voiceTools.GET("/official-clones", controller.GetAdminOfficialCloneOverview)
					// Remaining official credits and per-key health. Read-only,
					// and the adapter itself caches the upstream answer briefly.
					voiceTools.GET("/account", middleware.DisableCache(), controller.GetVoiceAccountHealth)
					// Voices only one pooled account can speak cannot follow
					// the balance. A copy on the other account fixes that at
					// the cost of one voice slot, so the operator decides.
					voiceTools.GET("/official-voices/mirrors", middleware.DisableCache(), controller.GetOfficialVoiceMirrors)
					voiceTools.POST("/official-voices/mirrors", controller.CreateOfficialVoiceMirror)
					voiceTools.DELETE("/official-voices/mirrors/:voiceId", controller.RemoveOfficialVoiceMirror)
					// Bought official accounts and the voice packages bound to
					// them. Adding an account sends its key, which the adapter
					// never echoes back.
					voiceTools.GET("/official-accounts", middleware.DisableCache(), middleware.VoicePackageWorkbench(), controller.GetOfficialAccountRegistry)
					voiceTools.POST("/official-accounts", middleware.VoicePackageWorkbench(), controller.AddOfficialAccount)
					voiceTools.POST("/official-accounts/sweep", middleware.VoicePackageWorkbench(), controller.SweepOfficialAccounts)
					voiceTools.POST("/official-accounts/:id", middleware.VoicePackageWorkbench(), controller.UpdateOfficialAccount)
					voiceTools.GET("/voice-package/teams", middleware.DisableCache(), middleware.VoicePackageWorkbench(), controller.AdminListVoicePackageTeams)
				}
				selfRoute.PUT("/self", middleware.CriticalRateLimit(), middleware.DisableCache(), controller.UpdateSelf)
				selfRoute.DELETE("/self", middleware.DisableCache(), controller.DeleteSelf)
				accessTokenRoute := selfRoute.Group("/access_tokens")
				accessTokenRoute.Use(middleware.DisableCache())
				{
					accessTokenRoute.GET("", controller.ListAccessTokens)
					accessTokenRoute.GET("/catalog", controller.GetAccessTokenCatalog)
					accessTokenRoute.GET("/scopes", controller.GetAccessTokenScopes)
					accessTokenRoute.POST("", middleware.CriticalRateLimit(), middleware.UserCriticalRateLimit("access-token"), controller.CreateAccessToken)
					accessTokenRoute.PATCH("/:id", middleware.CriticalRateLimit(), middleware.UserCriticalRateLimit("access-token"), controller.UpdateAccessToken)
					accessTokenRoute.DELETE("/:id", middleware.CriticalRateLimit(), middleware.UserCriticalRateLimit("access-token"), controller.DeleteAccessToken)
					accessTokenRoute.DELETE("/legacy", middleware.CriticalRateLimit(), middleware.UserCriticalRateLimit("access-token"), controller.RevokeLegacyAccessToken)
				}
				selfRoute.GET("/passkey", controller.PasskeyStatus)
				selfRoute.POST("/passkey/register/begin", middleware.UserCriticalRateLimit("security-verification"), middleware.DisableCache(), controller.PasskeyRegisterBegin)
				selfRoute.POST("/passkey/register/finish", middleware.UserCriticalRateLimit("security-verification"), middleware.DisableCache(), controller.PasskeyRegisterFinish)
				selfRoute.POST("/passkey/verify/begin", middleware.UserCriticalRateLimit("security-verification"), middleware.DisableCache(), controller.PasskeyVerifyBegin)
				selfRoute.POST("/passkey/verify/finish", middleware.UserCriticalRateLimit("security-verification"), middleware.DisableCache(), controller.PasskeyVerifyFinish)
				selfRoute.DELETE("/passkey", middleware.DisableCache(), controller.PasskeyDelete)
				selfRoute.GET("/aff", controller.GetAffCode)
				selfRoute.GET("/topup/info", controller.GetTopUpInfo)
				selfRoute.GET("/topup/self", controller.GetUserTopUps)
				selfRoute.POST("/topup", middleware.CriticalRateLimit(), controller.TopUp)
				selfRoute.POST("/pay", middleware.CriticalRateLimit(), controller.RequestEpay)
				selfRoute.POST("/amount", controller.RequestAmount)
				selfRoute.POST("/stripe/pay", middleware.CriticalRateLimit(), controller.RequestStripePay)
				selfRoute.POST("/stripe/amount", controller.RequestStripeAmount)
				selfRoute.POST("/creem/pay", middleware.CriticalRateLimit(), controller.RequestCreemPay)
				selfRoute.POST("/waffo/amount", controller.RequestWaffoAmount)
				selfRoute.POST("/waffo/pay", middleware.CriticalRateLimit(), controller.RequestWaffoPay)
				selfRoute.POST("/waffo-pancake/amount", controller.RequestWaffoPancakeAmount)
				selfRoute.POST("/waffo-pancake/pay", middleware.CriticalRateLimit(), controller.RequestWaffoPancakePay)
				selfRoute.POST("/aff_transfer", middleware.UserCriticalRateLimit("aff-transfer"), controller.TransferAffQuota)
				selfRoute.PUT("/setting", controller.UpdateUserSetting)

				// 2FA routes
				selfRoute.GET("/2fa/status", controller.Get2FAStatus)
				selfRoute.POST("/2fa/setup", middleware.UserCriticalRateLimit("security-verification"), middleware.DisableCache(), controller.Setup2FA)
				selfRoute.POST("/2fa/enable", middleware.UserCriticalRateLimit("security-verification"), middleware.DisableCache(), controller.Enable2FA)
				selfRoute.POST("/2fa/disable", middleware.DisableCache(), controller.Disable2FA)
				selfRoute.POST("/2fa/backup_codes", middleware.DisableCache(), controller.RegenerateBackupCodes)

				// Check-in routes
				selfRoute.GET("/checkin", controller.GetCheckinStatus)
				selfRoute.POST("/checkin", middleware.TurnstileCheck(), controller.DoCheckin)

				// Custom OAuth bindings
				selfRoute.GET("/oauth/bindings", controller.GetUserOAuthBindings)
				selfRoute.DELETE("/oauth/bindings/:provider_id", controller.UnbindCustomOAuth)
			}

			adminRoute := userRoute.Group("/")
			adminRoute.Use(middleware.AdminAuth())
			{
				adminRoute.GET("/", controller.GetAllUsers)
				adminRoute.GET("/topup", controller.GetAllTopUps)
				adminRoute.POST("/topup/complete", controller.AdminCompleteTopUp)
				adminRoute.GET("/search", controller.SearchUsers)
				adminRoute.GET("/:id/oauth/bindings", controller.GetUserOAuthBindingsByAdmin)
				adminRoute.DELETE("/:id/oauth/bindings/:provider_id", controller.UnbindCustomOAuthByAdmin)
				adminRoute.DELETE("/:id/bindings/:binding_type", controller.AdminClearUserBinding)
				adminRoute.GET("/:id", controller.GetUser)
				adminRoute.GET("/:id/voice-entitlement", controller.GetUserVoiceEntitlement)
				adminRoute.POST("/:id/voice-entitlement", controller.UpsertUserVoiceEntitlement)
				adminRoute.DELETE("/:id/voice-entitlement", controller.DeleteUserVoiceEntitlement)
				adminRoute.POST("/", controller.CreateUser)
				adminRoute.POST("/manage", controller.ManageUser)
				adminRoute.PUT("/", controller.UpdateUser)
				adminRoute.DELETE("/:id", controller.DeleteUser)
				adminRoute.DELETE("/:id/reset_passkey", controller.AdminResetPasskey)

				// Admin 2FA routes
				adminRoute.GET("/2fa/stats", controller.Admin2FAStats)
				adminRoute.DELETE("/:id/2fa", controller.AdminDisable2FA)
			}

		}

		// Subscription billing (plans, purchase, admin management)
		subscriptionRoute := apiRouter.Group("/subscription")
		subscriptionRoute.Use(middleware.UserAuth())
		{
			subscriptionRoute.GET("/plans", controller.GetSubscriptionPlans)
			subscriptionRoute.GET("/self", controller.GetSubscriptionSelf)
			subscriptionRoute.PUT("/self/preference", controller.UpdateSubscriptionPreference)
			subscriptionRoute.POST("/balance/pay", middleware.CriticalRateLimit(), controller.SubscriptionRequestBalancePay)
			subscriptionRoute.POST("/epay/pay", middleware.CriticalRateLimit(), controller.SubscriptionRequestEpay)
			subscriptionRoute.POST("/stripe/pay", middleware.CriticalRateLimit(), controller.SubscriptionRequestStripePay)
			subscriptionRoute.POST("/creem/pay", middleware.CriticalRateLimit(), controller.SubscriptionRequestCreemPay)
			subscriptionRoute.POST("/waffo-pancake/pay", middleware.CriticalRateLimit(), controller.SubscriptionRequestWaffoPancakePay)
		}
		subscriptionAdminRoute := apiRouter.Group("/subscription/admin")
		subscriptionAdminRoute.Use(middleware.AdminAuth())
		{
			subscriptionAdminRoute.GET("/plans", controller.AdminListSubscriptionPlans)
			subscriptionAdminRoute.POST("/plans", controller.AdminCreateSubscriptionPlan)
			subscriptionAdminRoute.PUT("/plans/:id", controller.AdminUpdateSubscriptionPlan)
			subscriptionAdminRoute.PATCH("/plans/:id", controller.AdminUpdateSubscriptionPlanStatus)
			subscriptionAdminRoute.POST("/bind", controller.AdminBindSubscription)
			subscriptionAdminRoute.POST("/plans/:id/subscriptions/reset", controller.AdminResetPlanSubscriptions)

			// User subscription management (admin)
			subscriptionAdminRoute.GET("/users/:id/subscriptions", controller.AdminListUserSubscriptions)
			subscriptionAdminRoute.POST("/users/:id/subscriptions", controller.AdminCreateUserSubscription)
			subscriptionAdminRoute.POST("/users/:id/subscriptions/reset", controller.AdminResetUserSubscriptionsByPlan)
			subscriptionAdminRoute.POST("/user_subscriptions/:id/invalidate", controller.AdminInvalidateUserSubscription)
			subscriptionAdminRoute.DELETE("/user_subscriptions/:id", controller.AdminDeleteUserSubscription)
		}

		// Subscription payment callbacks (no auth)
		apiRouter.POST("/subscription/epay/notify", anonymousRequestBodyLimit, controller.SubscriptionEpayNotify)
		apiRouter.GET("/subscription/epay/notify", controller.SubscriptionEpayNotify)
		apiRouter.GET("/subscription/epay/return", controller.SubscriptionEpayReturn)
		apiRouter.POST("/subscription/epay/return", anonymousRequestBodyLimit, controller.SubscriptionEpayReturn)
		apiRouter.GET("/upstream_health", middleware.AdminAuth(), controller.GetUpstreamHealth)

		optionRoute := apiRouter.Group("/option")
		optionRoute.Use(middleware.RootAuth())
		{
			optionRoute.GET("/", controller.GetOptions)
			optionRoute.GET("/request_policy", controller.GetRequestPolicy)
			optionRoute.PATCH("/request_policy", controller.UpdateRequestPolicy)
			optionRoute.PUT("/", controller.UpdateOption)
			optionRoute.PUT("/passkey/domains", controller.UpdatePasskeyDomains)
			optionRoute.GET("/model_pricing", controller.GetModelPricingConfig)
			optionRoute.GET("/model_pricing/issues", controller.GetModelPricingIssues)
			optionRoute.PATCH("/model_pricing", controller.UpdateModelPricingConfig)
			optionRoute.POST("/model_pricing/convert", controller.PreviewModelPricingConversion)
			optionRoute.POST("/model_pricing/preview", controller.PreviewModelPricing)
			optionRoute.POST("/payment_compliance", controller.ConfirmPaymentCompliance)
			optionRoute.GET("/channel_affinity_cache", controller.GetChannelAffinityCacheStats)
			optionRoute.DELETE("/channel_affinity_cache", controller.ClearChannelAffinityCache)
			optionRoute.POST("/rest_model_ratio", controller.ResetModelRatio)
			optionRoute.GET("/waffo-pancake/catalog", controller.ListWaffoPancakeCatalog)
			optionRoute.POST("/waffo-pancake/pair", controller.CreateWaffoPancakePair)
			optionRoute.POST("/waffo-pancake/save", controller.SaveWaffoPancake)
			optionRoute.POST("/waffo-pancake/subscription-product", controller.CreateWaffoPancakeSubscriptionProduct)
			optionRoute.GET("/waffo-pancake/subscription-product-options", controller.ListWaffoPancakeSubscriptionProductOptions)
		}

		// Custom OAuth provider management (root only)
		customOAuthRoute := apiRouter.Group("/custom-oauth-provider")
		customOAuthRoute.Use(middleware.RootAuth())
		{
			customOAuthRoute.POST("/discovery", controller.FetchCustomOAuthDiscovery)
			customOAuthRoute.GET("/", controller.GetCustomOAuthProviders)
			customOAuthRoute.GET("/:id", controller.GetCustomOAuthProvider)
			customOAuthRoute.POST("/", controller.CreateCustomOAuthProvider)
			customOAuthRoute.PUT("/:id", controller.UpdateCustomOAuthProvider)
			customOAuthRoute.DELETE("/:id", controller.DeleteCustomOAuthProvider)
		}
		performanceRoute := apiRouter.Group("/performance")
		performanceRoute.Use(middleware.RootAuth())
		{
			performanceRoute.GET("/stats", controller.GetPerformanceStats)
			performanceRoute.DELETE("/disk_cache", controller.ClearDiskCache)
			performanceRoute.POST("/reset_stats", controller.ResetPerformanceStats)
			performanceRoute.POST("/gc", controller.ForceGC)
			performanceRoute.GET("/logs", controller.GetLogFiles)
			performanceRoute.DELETE("/logs", controller.CleanupLogFiles)
		}
		ratioSyncRoute := apiRouter.Group("/ratio_sync")
		ratioSyncRoute.Use(middleware.RootAuth())
		{
			ratioSyncRoute.GET("/channels", controller.GetSyncableChannels)
			ratioSyncRoute.POST("/fetch", controller.FetchUpstreamRatios)
		}
		taskPluginRoute := apiRouter.Group("/plugin/task")
		taskPluginRoute.Use(middleware.RootAuth())
		{
			taskPluginRoute.GET("", controller.ListTaskPlugins)
			taskPluginRoute.POST("", controller.UploadTaskPlugin)
			taskPluginRoute.PUT("", controller.UploadTaskPlugin)
			taskPluginRoute.GET("/runtime/status", controller.GetTaskPluginRuntime)
			taskPluginRoute.GET("/marketplace/sources", controller.GetTaskPluginMarketplaceSources)
			taskPluginRoute.PUT("/marketplace/sources", controller.UpdateTaskPluginMarketplaceSources)
			taskPluginRoute.GET("/:key", controller.GetTaskPlugin)
			taskPluginRoute.GET("/:key/icon", controller.GetTaskPluginIcon)
			taskPluginRoute.GET("/:key/versions", controller.GetTaskPluginVersions)
			taskPluginRoute.POST("/:key/activate", controller.ActivateTaskPlugin)
			taskPluginRoute.POST("/:key/status", controller.SetTaskPluginStatus)
			taskPluginRoute.POST("/:key/dryrun", controller.DryRunTaskPlugin)
			taskPluginRoute.DELETE("/:key/versions/:version", controller.DeleteTaskPluginVersion)
		}
		handlePermissionRoute(apiRouter.Group("", middleware.AdminAuth()), http.MethodGet, "/task_plugin_options", authz.TaskPluginBind, controller.GetTaskPluginOptions)
		// Channel editors read the instances to bind them; changing them is
		// plugin management, as installing a plugin is.
		handlePermissionRoute(apiRouter.Group("", middleware.AdminAuth()), http.MethodGet, "/request_plugin/instances", authz.TaskPluginBind, controller.GetRequestPluginInstances)
		requestPluginRoute := apiRouter.Group("/request_plugin")
		requestPluginRoute.Use(middleware.RootAuth())
		{
			requestPluginRoute.PUT("/instances", controller.UpdateRequestPluginInstances)
			requestPluginRoute.POST("/dry_run", controller.DryRunRequestPlugins)
		}
		registerChannelRoutes(apiRouter)
		registerAuthzRoutes(apiRouter)
		assistantRoute := apiRouter.Group("/assistant")
		assistantRoute.Use(middleware.DisableCache(), middleware.UserAuth())
		{
			assistantRoute.POST("/chat", middleware.AssistantUserRateLimit(), controller.AssistantChat)
			assistantRoute.POST("/feedback", controller.SubmitAssistantFeedback)
			assistantRoute.POST("/support/tickets", controller.CreateSupportTicket)
			assistantRoute.GET("/support/my-tickets", controller.ListMyAssistantSupportTickets)
			assistantRoute.GET("/support/my-tickets/:id", controller.GetMyAssistantSupportTicket)
			assistantRoute.POST("/actions/:id/confirm", controller.AssistantConfirmAction)
			assistantRoute.POST("/actions/:id/cancel", controller.AssistantCancelAction)
		}
		// The operator inbox shares the /assistant/support prefix with the user
		// ticket endpoint, so it lives in its own group with admin auth.
		assistantSupportRoute := apiRouter.Group("/assistant/support")
		assistantSupportRoute.Use(middleware.DisableCache(), middleware.AdminAuth())
		{
			assistantSupportRoute.GET("/tickets", controller.ListAssistantSupportTickets)
			assistantSupportRoute.POST("/tickets/:id/resolve", controller.ResolveAssistantSupportTicket)
			assistantSupportRoute.GET("/tickets/:id/attachments/:index", controller.GetAssistantSupportAttachment)
			assistantSupportRoute.GET("/transcripts", controller.ListAssistantTranscripts)
		}

		tokenRoute := apiRouter.Group("/token")
		tokenRoute.Use(middleware.UserAuth())
		tokenRoute.Use(middleware.TokenOperationAudit())
		{
			tokenRoute.GET("/", controller.GetAllTokens)
			tokenRoute.GET("/search", middleware.SearchRateLimit(), controller.SearchTokens)
			tokenRoute.GET("/auto-groups", controller.GetTokenAutoGroups)
			tokenRoute.GET("/:id", controller.GetToken)
			tokenRoute.POST("/:id/key", middleware.CriticalRateLimit(), middleware.DisableCache(), controller.GetTokenKey)
			tokenRoute.POST("/", controller.AddToken)
			tokenRoute.PUT("/", controller.UpdateToken)
			tokenRoute.DELETE("/:id", controller.DeleteToken)
			tokenRoute.POST("/batch", controller.DeleteTokenBatch)
			tokenRoute.POST("/batch/keys", middleware.CriticalRateLimit(), middleware.DisableCache(), controller.GetTokenKeysBatch)
		}

		usageRoute := apiRouter.Group("/usage")
		usageRoute.Use(middleware.CORS(), middleware.CriticalRateLimit())
		{
			tokenUsageRoute := usageRoute.Group("/token")
			tokenUsageRoute.Use(middleware.TokenAuthReadOnly())
			{
				tokenUsageRoute.GET("/", controller.GetTokenUsage)
			}
		}

		redemptionRoute := apiRouter.Group("/redemption")
		redemptionRoute.Use(middleware.AdminAuth())
		{
			redemptionRoute.GET("/", controller.GetAllRedemptions)
			redemptionRoute.GET("/search", controller.SearchRedemptions)
			redemptionRoute.GET("/:id", controller.GetRedemption)
			redemptionRoute.POST("/", controller.AddRedemption)
			redemptionRoute.POST("/batch", controller.DeleteRedemptionBatch)
			redemptionRoute.PUT("/", controller.UpdateRedemption)
			redemptionRoute.DELETE("/invalid", controller.DeleteInvalidRedemption)
			redemptionRoute.DELETE("/:id", controller.DeleteRedemption)
		}
		handlePermissionRoute(apiRouter.Group("", middleware.DisableCache(), middleware.AdminAuth()), http.MethodGet, "/audit", authz.AuditRead, controller.GetAuditLogs)
		apiRouter.GET("/audit/self", middleware.DisableCache(), middleware.UserAuth(), controller.GetAuditLogs)
		logRoute := apiRouter.Group("/log")
		logRoute.GET("/", middleware.AdminAuth(), controller.GetAllLogs)
		logRoute.GET("/stat", middleware.AdminAuth(), controller.GetLogsStat)
		logRoute.GET("/self/stat", middleware.UserAuth(), controller.GetLogsSelfStat)
		logRoute.GET("/channel_affinity_usage_cache", middleware.AdminAuth(), controller.GetChannelAffinityUsageCacheStats)
		logRoute.GET("/search", middleware.AdminAuth(), controller.SearchAllLogs)
		logRoute.GET("/self", middleware.UserAuth(), controller.GetUserLogs)
		logRoute.GET("/export", middleware.AdminAuth(), controller.ExportAllLogs)
		logRoute.GET("/self/export", middleware.UserAuth(), controller.ExportUserLogs)
		logRoute.GET("/self/search", middleware.UserAuth(), middleware.SearchRateLimit(), controller.SearchUserLogs)

		systemTaskRoute := apiRouter.Group("/system-task")
		systemTaskRoute.Use(middleware.RootAuth())
		{
			systemTaskRoute.POST("/log-cleanup", controller.CreateLogCleanupSystemTask)
			systemTaskRoute.GET("/list", controller.ListSystemTasks)
			systemTaskRoute.DELETE("/history", controller.DeleteSystemTaskHistory)
			systemTaskRoute.GET("/current", controller.GetCurrentSystemTask)
			systemTaskRoute.GET("/:task_id", controller.GetSystemTask)
		}
		systemInfoRoute := apiRouter.Group("/system-info")
		systemInfoRoute.Use(middleware.RootAuth())
		{
			systemInfoRoute.GET("/instances", controller.ListSystemInstances)
			systemInfoRoute.GET("/sync", controller.GetNodeSync)
			systemInfoRoute.DELETE("/stale-instances", controller.DeleteStaleSystemInstances)
			systemInfoRoute.DELETE("/instances/:node_name", controller.DeleteStaleSystemInstance)
		}

		dataRoute := apiRouter.Group("/data")
		dataRoute.GET("/", middleware.AdminAuth(), controller.GetAllQuotaDates)
		dataRoute.GET("/users", middleware.AdminAuth(), controller.GetQuotaDatesByUser)
		dataRoute.GET("/self", middleware.UserAuth(), controller.GetUserQuotaDates)
		dataRoute.GET("/flow", middleware.AdminAuth(), controller.GetAllFlowQuotaDates)
		dataRoute.GET("/flow/self", middleware.UserAuth(), controller.GetUserFlowQuotaDates)
		dataRoute.GET("/business", middleware.AdminAuth(), controller.GetBusinessOverview)

		logRoute.Use(middleware.CORS(), middleware.CriticalRateLimit())
		{
			logRoute.GET("/token", middleware.TokenAuthReadOnly(), controller.GetLogByKey)
		}
		groupRoute := apiRouter.Group("/group")
		groupRoute.Use(middleware.AdminAuth())
		{
			groupRoute.GET("/", controller.GetGroups)
		}

		prefillGroupRoute := apiRouter.Group("/prefill_group")
		prefillGroupRoute.Use(middleware.AdminAuth())
		{
			prefillGroupRoute.GET("/", controller.GetPrefillGroups)
			prefillGroupRoute.POST("/", controller.CreatePrefillGroup)
			prefillGroupRoute.PUT("/", controller.UpdatePrefillGroup)
			prefillGroupRoute.DELETE("/:id", controller.DeletePrefillGroup)
		}

		mjRoute := apiRouter.Group("/mj")
		mjRoute.GET("/self", middleware.UserAuth(), controller.GetUserMidjourney)
		mjRoute.GET("/", middleware.AdminAuth(), controller.GetAllMidjourney)

		vibiJobs := apiRouter.Group("/user/voice-jobs")
		vibiJobs.Use(middleware.DisableCache(), middleware.UserAuth())
		{
			vibiJobs.GET("/history", controller.VibiJobList)
			vibiJobs.GET("/history/:task_id", controller.VibiJobDetail)
			vibiJobs.DELETE("/:task_id", middleware.CriticalRateLimit(), controller.DeleteVibiJob)
		}
		apiRouter.GET("/user/voice-models", middleware.DisableCache(), middleware.UserAuth(), controller.GetUserVoiceCapabilities)

		// Bring-your-own-key synthesis: the caller's ElevenLabs key arrives in
		// a request header, is used once and is never stored.
		byokRoute := apiRouter.Group("/user/byok")
		byokRoute.Use(middleware.DisableCache(), middleware.UserAuth())
		{
			byokRoute.GET("/account", controller.GetBYOKAccount)
			byokRoute.GET("/voices", controller.ListBYOKVoices)
			byokRoute.POST("/speech/:voice_id", controller.CreateBYOKSpeech)
			byokRoute.POST("/dialogue", controller.CreateBYOKDialogue)
			// Live transcription relay. The socket upgrades in the handler;
			// the caller's own key arrives in the WS subprotocol header.
			byokRoute.GET("/realtime-stt", controller.CreateBYOKRealtimeTranscription)
		}

		taskRoute := apiRouter.Group("/task")
		{
			taskRoute.GET("/self", middleware.UserAuth(), controller.GetUserTask)
			taskRoute.GET("", middleware.AdminAuth(), controller.GetAllTask)
			taskRoute.GET("/:task_id/artifacts", middleware.UserAuth(), controller.GetDashboardTaskArtifacts)
		}

		vendorRoute := apiRouter.Group("/vendors")
		vendorRoute.Use(middleware.AdminAuth())
		{
			vendorRoute.POST("/operations/preview", controller.PreviewVendorOperation)
			vendorRoute.POST("/operations", controller.ApplyVendorOperation)
			vendorRoute.GET("/", controller.GetAllVendors)
			vendorRoute.GET("/search", controller.SearchVendors)
			vendorRoute.GET("/:id", controller.GetVendorMeta)
			vendorRoute.POST("/", controller.CreateVendorMeta)
			vendorRoute.PUT("/", controller.UpdateVendorMeta)
			vendorRoute.DELETE("/:id", controller.DeleteVendorMeta)
		}

		modelsRoute := apiRouter.Group("/models")
		modelsRoute.Use(middleware.AdminAuth())
		{
			modelsRoute.GET("/sync_upstream/preview", controller.SyncUpstreamPreview)
			modelsRoute.POST("/sync_upstream", controller.SyncUpstreamModels)
			modelsRoute.POST("/delete", controller.BatchDeleteModelMeta)
			modelsRoute.GET("/missing", controller.GetMissingModels)
			modelsRoute.GET("/", controller.GetAllModelsMeta)
			modelsRoute.GET("/search", controller.SearchModelsMeta)
			modelsRoute.GET("/:id", controller.GetModelMeta)
			modelsRoute.POST("/", controller.CreateModelMeta)
			modelsRoute.PUT("/", controller.UpdateModelMeta)
			modelsRoute.DELETE("/:id", controller.DeleteModelMeta)
		}

		// Deployments (model deployment management)
		deploymentsRoute := apiRouter.Group("/deployments")
		deploymentsRoute.Use(middleware.AdminAuth())
		{
			deploymentsRoute.GET("/settings", controller.GetModelDeploymentSettings)
			deploymentsRoute.POST("/settings/test-connection", controller.TestIoNetConnection)
			deploymentsRoute.GET("/", controller.GetAllDeployments)
			deploymentsRoute.GET("/search", controller.SearchDeployments)
			deploymentsRoute.POST("/test-connection", controller.TestIoNetConnection)
			deploymentsRoute.GET("/hardware-types", controller.GetHardwareTypes)
			deploymentsRoute.GET("/locations", controller.GetLocations)
			deploymentsRoute.GET("/available-replicas", controller.GetAvailableReplicas)
			deploymentsRoute.POST("/price-estimation", controller.GetPriceEstimation)
			deploymentsRoute.GET("/check-name", controller.CheckClusterNameAvailability)
			deploymentsRoute.POST("/", controller.CreateDeployment)

			deploymentsRoute.GET("/:id", controller.GetDeployment)
			deploymentsRoute.GET("/:id/logs", controller.GetDeploymentLogs)
			deploymentsRoute.GET("/:id/containers", controller.ListDeploymentContainers)
			deploymentsRoute.GET("/:id/containers/:container_id", controller.GetContainerDetails)
			deploymentsRoute.PUT("/:id", controller.UpdateDeployment)
			deploymentsRoute.PUT("/:id/name", controller.UpdateDeploymentName)
			deploymentsRoute.POST("/:id/extend", controller.ExtendDeployment)
			deploymentsRoute.DELETE("/:id", controller.DeleteDeployment)
		}
	}

	// 生图作品墙：只对管理员开放，密钥在服务端，前端拿到的是代理后的数据
	galleryRoute := apiRouter.Group("/gallery")
	galleryRoute.Use(middleware.AdminAuth())
	{
		galleryRoute.GET("/works", controller.GetGalleryWorks)
		galleryRoute.DELETE("/works/:id", controller.DeleteGalleryWork)
		galleryRoute.PATCH("/works/:id", controller.UpdateGalleryWork)
	}
}
