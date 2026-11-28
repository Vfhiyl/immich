<script lang="ts">
  import { locale } from '#lib/stores/preferences.store.ts';
  import { getByteUnitString } from '#lib/utils/byte-units.ts';
  import { handleError } from '#lib/utils/handle-error.ts';
  import { deleteAppLog, getAppLogs, type AppLogDto } from '@immich/sdk';
  import {
    IconButton,
    Stack,
    Table,
    TableBody,
    TableCell,
    TableHeader,
    TableHeading,
    TableRow,
    Text,
    modalManager,
  } from '@immich/ui';
  import { mdiDeleteOutline } from '@mdi/js';
  import { DateTime } from 'luxon';
  import { onMount } from 'svelte';
  import { t } from 'svelte-i18n';

  // the logs users sent from the app: files on the server's disk, shown with where they are, not their contents
  let logs = $state<AppLogDto[]>();

  const load = async () => {
    try {
      logs = await getAppLogs();
    } catch (error) {
      handleError(error, $t('admin.app_logs_load_failed'));
    }
  };

  const onDelete = async (log: AppLogDto) => {
    const confirmed = await modalManager.showDialog({
      prompt: $t('admin.app_logs_delete_confirm', { values: { path: log.path } }),
    });
    if (!confirmed) {
      return;
    }
    try {
      await deleteAppLog({ id: log.id });
      await load();
    } catch (error) {
      handleError(error, $t('errors.cant_apply_changes'));
    }
  };

  onMount(() => void load());
</script>

<section data-testid="app-logs">
  <Stack gap={2}>
    <Text size="large" fontWeight="semi-bold">{$t('admin.app_logs')}</Text>
    <Text size="small" color="muted">{$t('admin.app_logs_description')}</Text>
    {#if logs && logs.length === 0}
      <Text size="small" color="muted">{$t('admin.app_logs_none')}</Text>
    {:else if logs}
      <Table striped spacing="tiny">
        <TableHeader>
          <TableHeading>{$t('admin.app_logs_sent')}</TableHeading>
          <TableHeading>{$t('admin.app_logs_user')}</TableHeading>
          <TableHeading>{$t('admin.app_logs_device')}</TableHeading>
          <TableHeading>{$t('admin.app_logs_size')}</TableHeading>
          <TableHeading class="w-2/5">{$t('admin.app_logs_path')}</TableHeading>
          <TableHeading class="w-12"></TableHeading>
        </TableHeader>
        <TableBody>
          {#each logs as log (log.id)}
            <TableRow>
              <TableCell>
                {DateTime.fromISO(log.createdAt).toLocaleString(DateTime.DATETIME_SHORT)}
                {#if log.reason === 'crash'}
                  · {$t('admin.app_logs_after_crash')}
                {/if}
              </TableCell>
              <TableCell>{log.userName} ({log.userEmail})</TableCell>
              <TableCell>{[log.device, log.appVersion].filter(Boolean).join(' · ')}</TableCell>
              <TableCell>{getByteUnitString(log.size, $locale)}</TableCell>
              <TableCell class="line-clamp-none font-mono text-xs break-all" data-testid="app-log-path"
                >{log.path}</TableCell
              >
              <TableCell>
                <IconButton
                  shape="round"
                  color="danger"
                  variant="ghost"
                  icon={mdiDeleteOutline}
                  aria-label={$t('delete')}
                  onclick={() => onDelete(log)}
                />
              </TableCell>
            </TableRow>
          {/each}
        </TableBody>
      </Table>
    {/if}
  </Stack>
</section>
