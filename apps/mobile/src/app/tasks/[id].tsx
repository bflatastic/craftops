import { KIND_SOURCE, PRIORITY_LABELS, awaitsApproval, canFollowUp, canRetry, canRunNow, canSendFixes, canTakeOver, roadmapDraft, taskRef, type Check, type Finding, type Repo, type Task, type TaskAction, type TaskDetail } from '@craftops/contracts';
import { STATE_META, statusMeta, space, type Tone } from '@craftops/design-tokens';
import { Stack, router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { EventRow } from '@/components/EventRow';
import { Icon, type IconName } from '@/components/Icon';
import { SendFixes } from '@/components/SendFixes';
import { StatusStrip } from '@/components/StatusStrip';
import { TaskRow } from '@/components/TaskRow';
import { Button, Chips, Field, ListPlaceholder, NavRow, Note, Row, SectionHeader, StatusBadge, T, useRefresh } from '@/components/ui';
import { ACTION_LABELS, ACTION_PENDING, controlBlock, legalActions, type ActionId } from '@/lib/actions';
import { formatSyncTime, formatUsd, shortSha } from '@/lib/format';
import { confirmTaskAction, openExternal, performTaskAction } from '@/lib/perform';
import { currentDetail, displayState, pullRequestOf, relatedTasks, repoLabel, selectRepos, selectTask, selectTaskWait, waitsForStart } from '@/lib/selectors';
import { getActive, resync, useRealtime } from '@/lib/session';
import { useTaskDetail } from '@/lib/task-detail';
import { toneColor, useColors } from '@/lib/theme';

const PLAN_LINES_COLLAPSED = 8;
const FILES_SHOWN = 30;
const TIMELINE_SHOWN = 8;
const PRIORITY_OPTIONS = PRIORITY_LABELS.map((label, id) => ({ id, label }));
/** Clock time for today, date and time for anything older. */
const dateTime = (iso: string) => formatSyncTime(Date.parse(iso), Date.now());
/** said before GitHub's number; a feature or a roadmap reading is named in full by `taskRef` */
const KIND_PREFIX: Partial<Record<Task['kind'], string>> = { issue: 'Issue ', pr_review: 'PR ' };

/** Push another task onto the native stack so Back restores the original task and scroll position. */
function RelatedTask({ id, index }: { id: string; index: number }) {
  const task = useRealtime((s) => selectTask(s, id));
  return (
    <NavRow
      label={task ? `${taskRef(task)} ${task.title}` : `Open related task ${index + 1}`}
      description={task ? STATE_META[displayState(task)].label : 'Load this task from the server.'}
      onPress={() => router.push({ pathname: '/tasks/[id]', params: { id } })}
    />
  );
}

function PlannedTask({ id, index, repo, block }: { id: string; index: number; repo: Repo; block: string | null }) {
  const task = useRealtime(s => selectTask(s, id));
  return task && task.repoId === repo.id
    ? <TaskRow task={task} repo={repoLabel(repo)} startable={waitsForStart(task, repo)} block={block} />
    : <RelatedTask id={id} index={index} />;
}

function DraftRoadmap({ id }: { id: string }) {
  // New task pre-fills the editable draft from this same snapshot.
  const task = useRealtime((s) => selectTask(s, id));
  if (!task || !roadmapDraft(task)) return null;
  return (
    <NavRow
      label="Draft roadmap update"
      description="Review the instructions before starting a documentation task."
      onPress={() => router.push({ pathname: '/new-task', params: { repo: task.repoId, report: task.id } })}
    />
  );
}

interface Mark {
  label: string;
  icon: IconName;
  tone: Tone;
}
const VERDICTS: Record<NonNullable<Task['reviewVerdict']>, Mark> = {
  approve: { label: 'Approved', icon: 'circle-check', tone: 'success' },
  request_changes: { label: 'Changes requested', icon: 'message-square-warning', tone: 'warning' },
  needs_human: { label: 'Needs a human decision', icon: 'octagon-alert', tone: 'warning' },
};
/** Shown only where the section header does not already say it. */
const SEVERITY_LABELS: Record<Finding['severity'], string | null> = { blocking: null, major: 'Major', minor: 'Minor', nit: 'Nit' };
const CHECK_STATUS: Record<Check['status'], Mark> = {
  passed: { label: 'Passed', icon: 'circle-check', tone: 'success' },
  failed: { label: 'Failed', icon: 'circle-x', tone: 'danger' },
  pending: { label: 'Pending', icon: 'clock', tone: 'neutral' },
  skipped: { label: 'Skipped', icon: 'skipped', tone: 'neutral' },
};

/** A row led by a status mark: icon, title, then muted detail lines. */
function MarkRow({ mark, title, lines, onPress, hint }: { mark: Mark; title: string; lines: (string | null)[]; onPress?: () => void; hint?: string }) {
  const c = useColors();
  const detail = lines.filter((line): line is string => Boolean(line));
  return (
    <Row onPress={onPress} accessible accessibilityLabel={[`${mark.label}. ${title}`, ...detail].join('. ')} accessibilityHint={hint} style={styles.line}>
      <Icon name={mark.icon} color={toneColor(c, mark.tone)} />
      <View style={styles.fill}>
        <T>{title}</T>
        {detail.map((line) => (
          <T key={line} variant="secondary" color="textMuted">
            {line}
          </T>
        ))}
      </View>
    </Row>
  );
}

function Findings({ title, findings }: { title: string; findings: Finding[] }) {
  if (findings.length === 0) return null;
  return (
    <>
      <SectionHeader title={title} detail={String(findings.length)} />
      {findings.map((finding) => {
        const where = [SEVERITY_LABELS[finding.severity], finding.file ? `${finding.file}${finding.line === null ? '' : `:${finding.line}`}` : null].filter(Boolean).join(' · ');
        return (
          <Row key={finding.id} accessible style={styles.column}>
            <T>{finding.title}</T>
            {where ? (
              <T variant="secondary" color="textMuted">
                {where}
              </T>
            ) : null}
            <T variant="secondary" color="textMuted">
              {finding.rationale}
            </T>
          </Row>
        );
      })}
    </>
  );
}

/** Everything that only the server can tell: review, evidence, files, timeline. */
function Evidence({ task, detail }: { task: Task; detail: TaskDetail }) {
  const c = useColors();
  const open = detail.findings.filter((finding) => finding.status === 'open');
  const settled = detail.findings.length - open.length;
  const additions = detail.changedFiles.reduce((sum, file) => sum + file.additions, 0);
  const deletions = detail.changedFiles.reduce((sum, file) => sum + file.deletions, 0);
  const timeline = [...detail.timeline].sort((a, b) => b.seq - a.seq).slice(0, TIMELINE_SHOWN);
  const verdict = task.reviewVerdict ? VERDICTS[task.reviewVerdict] : null;

  return (
    <>
      {verdict || detail.findings.length > 0 ? (
        <>
          <SectionHeader title="Review" />
          {detail.reviewStale ? (
            <View style={styles.block}>
              <Note tone="warning" icon="warning">
                {`Stale: the branch moved${task.headSha ? ` to ${shortSha(task.headSha)}` : ''} after this review and its checks. They no longer describe the current code.`}
              </Note>
            </View>
          ) : null}
          {verdict ? <MarkRow mark={verdict} title={verdict.label} lines={[task.reviewedSha ? `Reviewed at ${shortSha(task.reviewedSha)}` : null, settled > 0 ? `${settled} earlier findings addressed or dismissed` : null]} /> : null}
          <Findings title="Blocking findings" findings={open.filter((finding) => finding.severity === 'blocking')} />
          <Findings title="Optional findings" findings={open.filter((finding) => finding.severity !== 'blocking')} />
        </>
      ) : null}

      <SectionHeader title="Validation" detail={task.validatedSha ? `at ${shortSha(task.validatedSha)}` : undefined} />
      {detail.checks.length === 0 ? (
        <Row>
          <T variant="secondary" color="textMuted">
            No checks have run yet.
          </T>
        </Row>
      ) : (
        detail.checks.map((check) => {
          const stale = task.headSha !== null && check.sha !== task.headSha;
          return (
            <MarkRow
              key={check.id}
              mark={CHECK_STATUS[check.status]}
              title={check.name}
              lines={[`${CHECK_STATUS[check.status].label} · ${check.source === 'ci' ? 'CI' : 'Local'}${check.required ? ' · required' : ''} · ${shortSha(check.sha)}`, stale ? 'Stale: ran on an older commit' : null]}
              onPress={check.url ? () => openExternal(check.url) : undefined}
              hint={check.url ? 'Opens the check on GitHub.' : undefined}
            />
          );
        })
      )}

      <SectionHeader title="Changed files" detail={detail.changedFiles.length ? `${detail.changedFiles.length} files · +${additions} −${deletions}` : undefined} />
      {detail.changedFiles.length === 0 ? (
        <Row>
          <T variant="secondary" color="textMuted">
            No changes yet.
          </T>
        </Row>
      ) : (
        detail.changedFiles.slice(0, FILES_SHOWN).map((file) => (
          <Row key={file.path} accessible accessibilityLabel={`${file.path}, ${file.status}. ${file.additions} additions, ${file.deletions} deletions.`}>
            <T variant="mono" numberOfLines={1} ellipsizeMode="head" style={styles.fill}>
              {file.path}
            </T>
            <T variant="mono" style={{ color: c.success }}>
              +{file.additions}
            </T>
            <T variant="mono" style={{ color: c.danger }}>
              −{file.deletions}
            </T>
          </Row>
        ))
      )}
      {detail.changedFiles.length > FILES_SHOWN ? (
        <Row>
          <T variant="secondary" color="textMuted">
            And {detail.changedFiles.length - FILES_SHOWN} more. The full diff is on GitHub and in the desktop app.
          </T>
        </Row>
      ) : null}

      <SectionHeader title="Timeline" />
      {timeline.map((event) => (
        <EventRow key={event.id} event={event} linkToTask={false} />
      ))}
    </>
  );
}

export default function TaskScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const c = useColors();
  const { live, task, detail: fetched, loadError, load } = useTaskDetail(id);
  const repos = useRealtime(selectRepos);
  const wait = useRealtime((s) => selectTaskWait(s, task ?? null));
  const [planOpen, setPlanOpen] = useState(false);
  const [pending, setPending] = useState<ActionId | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // offline the request could hang until the system gives up: retry the connection first, and load only once it is back
  const { refreshControl } = useRefresh(async () => (await resync()) && load());
  if (!task) {
    return (
      <ScrollView contentInsetAdjustmentBehavior="automatic">
        <StatusStrip />
        <ListPlaceholder phase={loadError ? 'error' : live ? 'loading' : 'ready'} error={loadError} onRetry={() => void load()} title="This task is not in the offline copy. It will load when the server is reachable." />
      </ScrollView>
    );
  }

  // During a refresh, checks and actions must refer to the same revision as the task header.
  const detail = currentDetail(task, fetched);
  const state = displayState(task);
  const meta = statusMeta(state, wait, !!task.planRequest);
  const repo = repos.find((r) => r.id === task.repoId);
  const slug = repo && repoLabel(repo);
  const roadmap = task.kind === 'roadmap';
  const comparison = roadmap && !!task.brief;
  const report = roadmap && task.state === 'closed';
  const pull = pullRequestOf(task, slug);
  const githubLabel = pull?.url ? `Open pull request #${pull.number} on GitHub` : `Open the ${KIND_SOURCE[task.kind].toLowerCase()} on GitHub`;
  const related = relatedTasks(task, detail);
  const { role } = getActive().session.device;
  const block = controlBlock(role, live);
  const links = related ? (
    <>
      <SectionHeader title={task.planRequest ? 'Proposed tasks' : related.title} detail={String(related.ids.length)} />
      {related.ids.map((relatedId, index) => task.planRequest && repo
        ? <PlannedTask key={relatedId} id={relatedId} index={index} repo={repo} block={block} />
        : <RelatedTask key={relatedId} id={relatedId} index={index} />)}
    </>
  ) : null;
  const actions = legalActions(task.state, role, waitsForStart(task, repo), canRetry(task), awaitsApproval(task), canRunNow(task, repo), canTakeOver(task), canFollowUp(task, detail?.findings ?? []));
  const buttons = actions.filter((action): action is Exclude<ActionId, 'reprioritize'> => action !== 'reprioritize');

  const run = async (action: TaskAction) => {
    if (!(await confirmTaskAction(task, action))) return;
    setActionError(null);
    setPending(action.action);
    // resolves once the server's own update shows the change
    const failure = await performTaskAction(task, action);
    // a deleted task has no screen left to show
    if (!failure && action.action === 'delete') return router.back();
    setPending(null);
    setActionError(failure);
  };

  return (
    <View style={styles.fill}>
      <Stack.Screen options={{ title: taskRef(task) }} />
      <ScrollView contentInsetAdjustmentBehavior="automatic" stickyHeaderIndices={[0]} contentContainerStyle={styles.content} refreshControl={refreshControl}>
        <StatusStrip />
        <View style={styles.header}>
          <T variant="title" accessibilityRole="header" selectable>
            {task.title}
          </T>
          <View style={styles.meta}>
            <StatusBadge state={state} wait={wait} plan={!!task.planRequest} />
            <T variant="secondary" color="textMuted">
              {KIND_PREFIX[task.kind]}
              {taskRef(task)}
            </T>
            <T variant="secondary" color="textMuted" style={styles.shrink}>
              {slug ?? 'Unknown repository'}
            </T>
          </View>
          {report ? null : (
            <T variant="secondary" color="textMuted">
              {meta.description}
            </T>
          )}
          {task.stateReason ? (
            <Note quiet tone={meta.tone === 'danger' || meta.tone === 'warning' ? meta.tone : 'neutral'} icon={meta.tone === 'danger' || meta.tone === 'warning' ? 'warning' : 'info'}>
              {task.stateReason}
            </Note>
          ) : null}
          {canSendFixes(task) ? <SendFixes source={task} messages={detail?.messages ?? []} disabled={block !== null || pending !== null} /> : null}
        </View>

        <NavRow label="Show in workspace" description="Trace agent runs and related tasks." onPress={() => router.push({ pathname: '/workspace', params: { task: id } })} />
        {(!roadmap || task.planRequest) && links}
        {task.planRequest && <View>
          <SectionHeader title="Your goal" />
          <Row><T selectable>{task.planRequest}</T></Row>
        </View>}

        <Row onPress={() => openExternal(pull?.url ?? task.url)} accessibilityLabel={githubLabel}>
          <T color="accent" style={styles.fill}>
            {githubLabel}
          </T>
          <Icon name="external" color={c.accentText} size={16} />
        </Row>

        <Row onPress={() => router.push({ pathname: '/chat/[id]', params: { id } })} accessibilityLabel="Chat with the agent" accessibilityHint="Opens the chat of this task." style={styles.nowrap}>
          <Icon name="chat" color={c.textMuted} />
          <View style={styles.fill}>
            <T>Chat with the agent</T>
            <T variant="secondary" color="textMuted" numberOfLines={2}>
              {detail?.messages.at(-1)?.text || 'Add details, change direction or ask for more work.'}
            </T>
          </View>
          <Icon name="chevron-right" color={c.textFaint} size={16} />
        </Row>

        {!report ? (
          <>
            <SectionHeader title="Priority" detail={pending === 'reprioritize' ? ACTION_PENDING.reprioritize : undefined} />
            <Chips label="Priority" options={PRIORITY_OPTIONS} value={task.priority} disabled={block !== null || pending !== null || !actions.includes('reprioritize')} onChange={(priority) => priority !== task.priority && void run({ action: 'reprioritize', priority })} />
          </>
        ) : null}

        {task.brief ? (
          <>
            <SectionHeader title={comparison ? 'Reference app' : 'What to build'} />
            <View style={styles.block}>
              <T variant="secondary" selectable>
                {task.brief}
              </T>
            </View>
          </>
        ) : null}

        {task.plan ? (
          <>
            <SectionHeader title={comparison ? 'Comparison report' : 'Plan'} />
            <View style={styles.block}>
              <T variant="secondary" numberOfLines={planOpen ? undefined : PLAN_LINES_COLLAPSED} selectable>
                {task.plan}
              </T>
            </View>
            <Row onPress={() => setPlanOpen((open) => !open)} accessibilityState={{ expanded: planOpen }}>
              <T variant="secondary" color="accent">
                {planOpen ? 'Show less' : comparison ? 'Show the full report' : 'Show the full plan'}
              </T>
            </Row>
            {comparison && repo?.enabled ? <DraftRoadmap id={task.id} /> : null}
          </>
        ) : null}

        {roadmap ? (!task.planRequest && links) : (
          <>
            <SectionHeader title="Pull request" />
            <Field label="Pull request" value={pull ? `#${pull.number}` : 'Not opened yet'} />
            {task.closesIssue === null ? null : <Field label="Closes issue" value={`#${task.closesIssue}`} />}
            {task.branch ? <Field label="Branch" value={task.branch} mono /> : null}
            {task.headSha ? <Field label="Head commit" value={shortSha(task.headSha)} mono /> : null}
            <Field label="Revisions" value={String(task.revision)} />
          </>
        )}

        {detail ? (
          <Evidence task={task} detail={detail} />
        ) : (
          <View style={styles.block}>
            {loadError ? (
              <>
                <Note tone="danger" icon="warning">
                  {loadError}
                </Note>
                <Button label="Retry" onPress={() => void load()} />
              </>
            ) : live ? (
              <View style={styles.loading} accessible accessibilityRole="progressbar" accessibilityLabel="Loading review, checks and files">
                <ActivityIndicator color={c.textMuted} />
                <T variant="secondary" color="textMuted">
                  Loading review, checks and files
                </T>
              </View>
            ) : (
              <Note icon="offline">Review findings, checks, changed files and the timeline load from the server and are not available offline.</Note>
            )}
          </View>
        )}

        <SectionHeader title="Cost" detail={task.usage.estimated ? 'Estimated' : undefined} />
        <Field label="Spent" value={formatUsd(task.usage.costUsd)} />
        <Field label="Tokens" value={`${task.usage.inputTokens.toLocaleString()} in · ${task.usage.outputTokens.toLocaleString()} out`} />
        <Field label="Attempts" value={String(task.attempts)} />

        <SectionHeader title="Dates" />
        {task.openedAt ? <Field label="Opened on GitHub" value={dateTime(task.openedAt)} /> : null}
        <Field label="Picked up" value={dateTime(task.createdAt)} />
        {task.finishedAt ? <Field label="Finished" value={dateTime(task.finishedAt)} /> : null}
      </ScrollView>

      <SafeAreaView edges={['bottom', 'left', 'right']} style={{ backgroundColor: c.bg }}>
        <View style={[styles.actions, { borderTopColor: c.border }]}>
          {actionError ? (
            <Note tone="danger" icon="warning">
              {actionError}
            </Note>
          ) : buttons.length === 0 ? (
            <Note>{`This task is ${meta.label.toLowerCase()}. No actions are available.`}</Note>
          ) : block ? (
            <Note>{block}</Note>
          ) : null}
          {buttons.length > 0 ? (
            <View style={styles.buttons}>
              {buttons.map((action) => (
                <Button
                  key={action}
                  style={styles.button}
                  variant={action === 'cancel' || action === 'delete' ? 'danger' : action === 'pause' || action === 'skip_ci' ? 'secondary' : 'primary'}
                  label={pending === action ? ACTION_PENDING[action] : ACTION_LABELS[action]}
                  pending={pending === action}
                  disabled={block !== null || pending !== null}
                  onPress={() => void run({ action })}
                />
              ))}
            </View>
          ) : null}
        </View>
      </SafeAreaView>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  shrink: { flexShrink: 1 },
  content: { paddingBottom: space[8] },
  header: { gap: space[4], paddingHorizontal: space[6], paddingVertical: space[6] },
  meta: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: space[5], rowGap: space[1] },
  nowrap: { flexWrap: 'nowrap' },
  line: { flexWrap: 'nowrap', alignItems: 'flex-start' },
  column: { flexDirection: 'column', flexWrap: 'nowrap', alignItems: 'stretch' },
  block: { gap: space[5], paddingHorizontal: space[6], paddingVertical: space[5] },
  loading: { flexDirection: 'row', alignItems: 'center', gap: space[4] },
  actions: { gap: space[4], paddingHorizontal: space[6], paddingVertical: space[5], borderTopWidth: StyleSheet.hairlineWidth },
  buttons: { flexDirection: 'row', flexWrap: 'wrap', gap: space[4] },
  button: { flexGrow: 1 },
});
