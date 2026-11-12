package assistant

import (
	"testing"

	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/setting/assistant_setting"
	"github.com/stretchr/testify/require"
)

// "谢谢" used to sit in genericKnowledgeTerms, so a bare thank-you produced no
// query terms at all and could never reach an approved entry. Keep it out of
// the stoplist: the reviewed greeting entry is what tells the model to answer
// with one short line instead of the clarification prompt.
func TestKnowledgeBareGratitudeReachesReviewedEntry(t *testing.T) {
	entry := assistant_setting.KnowledgeEntry{
		Title:    "用户只打招呼时怎么回应",
		Content:  "用户只道谢时回一句不客气，不要展开排查步骤。",
		Kind:     "answer",
		Keywords: []string{"谢谢"},
	}
	raw := reviewedScopedKnowledge(t, entry)

	thanks := SelectKnowledge(raw, []dto.Message{{Role: "user", Content: "谢谢"}})
	require.Len(t, thanks.Sources, 1)
	require.Contains(t, string(thanks.ContextJSON), "不要展开排查步骤")

	withQuestion := SelectKnowledge(raw, []dto.Message{{Role: "user", Content: "谢谢，API Key 怎么建？"}})
	require.Len(t, withQuestion.Sources, 1)
}
