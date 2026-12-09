/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { SystemBehaviorSection } from '../general/system-behavior-section'
import { EmailSettingsSection } from '../integrations/email-settings-section'
import { MonitoringSettingsSection } from '../integrations/monitoring-settings-section'
import { WorkerSettingsSection } from '../integrations/worker-settings-section'
import { LogSettingsSection } from '../maintenance/log-settings-section'
import { PerformanceSection } from '../maintenance/performance-section'
import { UpdateCheckerSection } from '../maintenance/update-checker-section'
import type { OperationsSettings } from '../types'
import { attachSectionBuilders } from '../utils/section-registry'
import { OPERATIONS_SECTION_NAV, type OperationsSectionId } from './section-nav'

const operationsRegistry = attachSectionBuilders<
  OperationsSectionId,
  OperationsSettings,
  [string | null | undefined, number | null | undefined]
>(OPERATIONS_SECTION_NAV, {
  behavior: (settings: OperationsSettings) => (
    <SystemBehaviorSection
      defaultValues={{
        DefaultCollapseSidebar: settings.DefaultCollapseSidebar,
        DemoSiteEnabled: settings.DemoSiteEnabled,
        SelfUseModeEnabled: settings.SelfUseModeEnabled,
      }}
    />
  ),
  alerts: (settings: OperationsSettings) => (
    <MonitoringSettingsSection
      defaultValues={{
        'perf_metrics_setting.enabled':
          settings['perf_metrics_setting.enabled'] ?? true,
        'perf_metrics_setting.flush_interval':
          settings['perf_metrics_setting.flush_interval'] ?? 5,
        'perf_metrics_setting.bucket_time':
          settings['perf_metrics_setting.bucket_time'] ?? 'hour',
        'perf_metrics_setting.retention_days':
          settings['perf_metrics_setting.retention_days'] ?? 0,
      }}
    />
  ),
  email: (settings: OperationsSettings) => (
    <EmailSettingsSection
      defaultValues={{
        QuotaRemindEnabled: settings.QuotaRemindEnabled,
        QuotaRemindThreshold: settings.QuotaRemindThreshold,
        EmailProvider: settings.EmailProvider,
        ResendApiKey: settings.ResendApiKey,
        ResendKeyConfigured: settings.ResendKeyConfigured,
        ResendFrom: settings.ResendFrom,
        SMTPServer: settings.SMTPServer,
        SMTPPort: settings.SMTPPort,
        SMTPAccount: settings.SMTPAccount,
        SMTPFrom: settings.SMTPFrom,
        SMTPToken: settings.SMTPToken,
        SMTPSSLEnabled: settings.SMTPSSLEnabled,
        SMTPStartTLSEnabled: settings.SMTPStartTLSEnabled,
        SMTPInsecureSkipVerify: settings.SMTPInsecureSkipVerify,
        SMTPForceAuthLogin: settings.SMTPForceAuthLogin,
      }}
    />
  ),
  worker: (settings: OperationsSettings) => (
    <WorkerSettingsSection
      defaultValues={{
        WorkerUrl: settings.WorkerUrl,
        WorkerValidKey: settings.WorkerValidKey,
        WorkerAllowHttpImageRequestEnabled:
          settings.WorkerAllowHttpImageRequestEnabled,
      }}
    />
  ),
  logs: (settings: OperationsSettings) => (
    <LogSettingsSection
      defaultValues={{
        LogConsumeEnabled: Boolean(settings.LogConsumeEnabled),
        'log_setting.user_export_enabled':
          settings['log_setting.user_export_enabled'] ?? true,
        'log_setting.max_range_days':
          settings['log_setting.max_range_days'] ?? 365,
        'system_task_setting.retention_days':
          settings['system_task_setting.retention_days'] ?? 30,
      }}
    />
  ),
  performance: (settings: OperationsSettings) => (
    <PerformanceSection
      defaultValues={{
        'performance_setting.disk_cache_enabled':
          settings['performance_setting.disk_cache_enabled'] ?? false,
        'performance_setting.disk_cache_threshold_mb':
          settings['performance_setting.disk_cache_threshold_mb'] ?? 10,
        'performance_setting.disk_cache_max_size_mb':
          settings['performance_setting.disk_cache_max_size_mb'] ?? 1024,
        'performance_setting.disk_cache_path':
          settings['performance_setting.disk_cache_path'] ?? '',
        'performance_setting.monitor_enabled':
          settings['performance_setting.monitor_enabled'] ?? false,
        'performance_setting.monitor_cpu_threshold':
          settings['performance_setting.monitor_cpu_threshold'] ?? 90,
        'performance_setting.monitor_memory_threshold':
          settings['performance_setting.monitor_memory_threshold'] ?? 90,
        'performance_setting.monitor_disk_threshold':
          settings['performance_setting.monitor_disk_threshold'] ?? 95,
      }}
    />
  ),
  'update-checker': (
    _settings: OperationsSettings,
    currentVersion?: string | null,
    startTime?: number | null
  ) => (
    <UpdateCheckerSection
      currentVersion={currentVersion}
      startTime={startTime}
    />
  ),
})

export const getOperationsSectionContent = operationsRegistry.getSectionContent
export const getOperationsSectionMeta = operationsRegistry.getSectionMeta
