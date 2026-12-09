package controller

import (
	"testing"

	"github.com/QuantumNous/new-api/model"
	"github.com/stretchr/testify/assert"
)

func TestFilterVendorsByPricing(t *testing.T) {
	vendors := []model.PricingVendor{
		{ID: 1, Name: "Anthropic"},
		{ID: 2, Name: "OpenAI"},
		{ID: 5, Name: "Google"},
		{ID: 18, Name: "ElevenLabs"},
	}

	tests := []struct {
		name     string
		pricing  []model.Pricing
		expected []model.PricingVendor
	}{
		{
			name: "keeps only vendors used by visible models",
			pricing: []model.Pricing{
				{ModelName: "gpt-image-2", VendorID: 2},
				{ModelName: "eleven-v4", VendorID: 18},
				{ModelName: "gpt-image-2-4k", VendorID: 2},
			},
			expected: []model.PricingVendor{vendors[1], vendors[3]},
		},
		{
			name:     "returns no vendors when no models are visible",
			pricing:  []model.Pricing{{ModelName: "unassigned", VendorID: 0}},
			expected: []model.PricingVendor{},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assert.Equal(t, tt.expected, filterVendorsByPricing(vendors, tt.pricing))
		})
	}
}
