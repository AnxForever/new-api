package common

// SubscriptionUsageScope is the trusted billing context used to decide which
// subscription sources may fund a request. It is never accepted from clients.
type SubscriptionUsageScope string

const (
	SubscriptionUsageGeneral       SubscriptionUsageScope = "general"
	SubscriptionUsageOfficialVoice SubscriptionUsageScope = "official_voice"
)
