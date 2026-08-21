package service

import (
	"testing"

	"github.com/stretchr/testify/assert"
)

// 上游 slot_status 的 status 字段不可用于渲染：实测同一分组里 total_requests=0
// 的空槽与 success_rate=100 的满分槽都会返回 blue。页面的徽章、时间槽色条和底部
// 图例三者必须同一口径，因此状态由这里按请求数与成功率重新判定，阈值即图例上
// 写明的「健康 85%+ / 降级 50%+ / 异常 低于 50% / 无数据」。
func TestHealthStatusOfMatchesLegendThresholds(t *testing.T) {
	cases := []struct {
		name          string
		totalRequests int64
		successRate   float64
		expected      string
	}{
		{name: "no request in window is empty regardless of rate", totalRequests: 0, successRate: 100, expected: HealthStatusEmpty},
		{name: "negative request count is empty", totalRequests: -1, successRate: 100, expected: HealthStatusEmpty},
		{name: "perfect rate is healthy", totalRequests: 10, successRate: 100, expected: HealthStatusGreen},
		{name: "healthy threshold is inclusive", totalRequests: 10, successRate: 85, expected: HealthStatusGreen},
		{name: "just below healthy threshold is degraded", totalRequests: 10, successRate: 84.99, expected: HealthStatusYellow},
		{name: "degraded threshold is inclusive", totalRequests: 10, successRate: 50, expected: HealthStatusYellow},
		{name: "just below degraded threshold is unhealthy", totalRequests: 10, successRate: 49.99, expected: HealthStatusRed},
		{name: "total failure is unhealthy", totalRequests: 10, successRate: 0, expected: HealthStatusRed},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.expected, healthStatusOf(tc.totalRequests, tc.successRate))
		})
	}
}
