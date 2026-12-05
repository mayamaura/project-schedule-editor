// @req F-502, F-504, F-513, F-514, F-515, F-517, F-520, F-523, NF-019
// 履歴に残す・履歴・戻す・診断、作業版（現在地の常時表示・切替・作成）、正式版への反映 / 共有。
// UI に Git 用語を出さない（docs/git-ux.html）。「未記録の変更」は、最後に履歴に残した版と今の日程の diffSchedule（F-509）。
import { useEffect, useMemo, useRef, useState } from 'react';
import { diffSchedule, newIssues, parseSchedule, defaultCalendar, parseAiPrompts, parseViews, parseCalendar, parseTemplates, serializeCalendar, serializeTemplate, summarizeChange, type Calendar, type Id, type PromptTemplate, type SavedView, type Schedule, type Template } from '@domain/index';
import { t } from './i18n';
import { CompareDialog, type CompareTarget } from './CompareDialog';
import { SyncWizard } from './SyncWizard';
import { MenuButton } from './Menu';

type GitState = Awaited<ReturnType<typeof window.api.invoke<'git:state'>>>;
type LogEntry = Awaited<ReturnType<typeof window.api.invoke<'git:log'>>>[number];
type Diag = Awaited<ReturnType<typeof window.api.invoke<'git:diagnose'>>>[number];
type Works = Awaited<ReturnType<typeof window.api.invoke<'work:list'>>>;

type Dialog = 'save' | 'history' | 'diagnose' | 'works' | 'sync' | 'resume' | null;

/** 画面の他の部分が知っておくべき版の状態（正式版の直接編集の確認に使う）。 */
export interface VersionInfo {
  readonly branch: string | null;
  /** 履歴が 1 件以上ある。 */
  readonly hasHistory: boolean;
  /** 履歴機能を使える（Git があり、履歴を始めている）。 */
  readonly isRepo: boolean;
}

/** 画面の他の部分（コマンドパレット・ショートカット）から版の操作を呼ぶ口。 */
export interface VersionApi {
  openSave(): void;
  openHistory(): void;
  openCompare(): void;
  openSync(): void;
  openWorks(): void;
  openDiagnose(): void;
}

export function VersionControls({
  schedule,
  templates,
  calendar,
  sharedPrompts,
  sharedViews,
  aiNotes,
  onSaved,
  edits,
  flush,
  onRestore,
  onReload,
  onInfo,
  openWorksSignal,
  apiRef,
}: {
  schedule: Schedule;
  /** 標準日程（履歴に残す変更の一覧と件数に含める）。 */
  templates: Readonly<Record<Id, Template>>;
  /** カレンダー設定（履歴に残す変更の一覧に含める）。 */
  calendar: Calendar;
  /** チーム共有の AI の指示・観点（変更一覧に含める）。 */
  sharedPrompts: readonly PromptTemplate[];
  /** チーム共有のビュー（変更一覧に含める）。 */
  sharedViews: readonly SavedView[];
  /** 適用した AI 提案の要約（履歴に残すメモに「AI提案」と付記する。F-711）。 */
  aiNotes: readonly string[];
  /** 履歴に残したあと（AI 提案の記録を空にする）。 */
  onSaved: () => void;
  /** 編集のたびに増える（未記録の変更を数え直す合図）。 */
  edits: number;
  /** 自動保存の書き出しを完了させる（履歴に残す直前などに呼ぶ）。 */
  flush: () => Promise<void>;
  onRestore: (s: Schedule) => void;
  /** 版の切り替え・取り込みの後に、日程データを読み直す。 */
  onReload: () => Promise<void>;
  onInfo: (v: VersionInfo) => void;
  /** 増えると「版の切り替え」を開く（正式版の直接編集の確認から）。 */
  openWorksSignal: number;
  apiRef: { current: VersionApi | null };
}) {
  const [git, setGit] = useState<GitState | null>(null);
  const [works, setWorks] = useState<Works | null>(null);
  const [dialog, setDialog] = useState<Dialog>(null);
  const [note, setNote] = useState('');
  const [memo, setMemo] = useState('');
  const [identity, setIdentity] = useState<{ name: string; email: string } | null>(null);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [compare, setCompare] = useState<CompareTarget | null>(null);
  const [logAuthor, setLogAuthor] = useState('');
  const [logFrom, setLogFrom] = useState('');
  const [logTo, setLogTo] = useState('');
  const [diag, setDiag] = useState<Diag[]>([]);
  const [newName, setNewName] = useState('');
  const [remoteUrl, setRemoteUrl] = useState('');

  const refresh = async (): Promise<void> => {
    const g = await window.api.invoke('git:state');
    setGit(g);
    if (g.available && g.isRepo) setWorks(await window.api.invoke('work:list'));
  };
  useEffect(() => {
    void (async () => {
      await refresh();
      // 反映・共有の途中で終了していたら、続きから再開かやり直しを選べる（F-521）
      const [st, flow] = [await window.api.invoke('git:state'), await window.api.invoke('flow:get')];
      if (flow || st.inMerge) setDialog('resume');
    })();
  }, []);
  useEffect(() => {
    if (git) onInfo({ branch: git.branch, hasHistory: git.head !== null, isRepo: git.available && git.isRepo });
  }, [git]);
  // 合図が「増えたとき」だけ開く（作り直されたときに、過去の合図で勝手に開かない）
  const seenSignal = useRef(openWorksSignal);
  useEffect(() => {
    if (openWorksSignal !== seenSignal.current) {
      seenSignal.current = openWorksSignal;
      setNote('');
      setDialog('works');
    }
  }, [openWorksSignal]);

  const head = useMemo(() => {
    if (!git?.head) return null;
    const p = parseSchedule(git.head);
    return p.status === 'ok' ? p.schedule : null;
  }, [git]);
  const lines = useMemo(() => {
    if (!head || !git?.head) return [];
    const before = parseTemplates(git.head).templates;
    const tplLines: string[] = [];
    for (const [id, tp] of Object.entries(templates)) {
      const old = before[id];
      if (!old) tplLines.push(t('tpl.chgAdd', { name: tp.name }));
      else if (serializeTemplate(old) !== serializeTemplate(tp)) tplLines.push(t('tpl.chgEdit', { name: tp.name }));
    }
    for (const [id, tp] of Object.entries(before)) if (!templates[id]) tplLines.push(t('tpl.chgDelete', { name: tp.name }));
    const beforePrompts = parseAiPrompts(git.head).prompts;
    for (const pr of sharedPrompts) {
      const old = beforePrompts.find((x) => x.id === pr.id);
      if (!old) tplLines.push(t('ai.chgAdd', { name: pr.name }));
      else if (JSON.stringify(old) !== JSON.stringify(pr)) tplLines.push(t('ai.chgEdit', { name: pr.name }));
    }
    for (const old of beforePrompts) if (!sharedPrompts.some((x) => x.id === old.id)) tplLines.push(t('ai.chgDelete', { name: old.name }));
    const beforeViews = parseViews(git.head).views;
    for (const vw of sharedViews) {
      const old = beforeViews.find((x) => x.id === vw.id);
      if (!old) tplLines.push(t('flt.chgAdd', { name: vw.name }));
      else if (JSON.stringify(old) !== JSON.stringify(vw)) tplLines.push(t('flt.chgEdit', { name: vw.name }));
    }
    for (const old of beforeViews) if (!sharedViews.some((x) => x.id === old.id)) tplLines.push(t('flt.chgDelete', { name: old.name }));
    const oldCal = git.head['calendar.json'];
    const oldCalParsed = oldCal !== undefined ? parseCalendar(oldCal) : null;
    const oldText = oldCalParsed?.ok ? serializeCalendar(oldCalParsed.calendar) : serializeCalendar(defaultCalendar());
    if (oldText !== serializeCalendar(calendar)) tplLines.push(t('cal.chgEdit'));
    return [...diffSchedule(head, schedule).map(summarizeChange), ...tplLines];
  }, [head, git, templates, calendar, sharedPrompts, sharedViews, schedule, edits]);

  apiRef.current = null;
  if (!git) return null;
  if (!git.available) return <span className="issues">{t('ver.noGit')}</span>;
  if (!git.isRepo) {
    return (
      <>
        <span>{t('ver.notRepo')}</span>
        <button type="button" data-testid="ver-init" onClick={() => void window.api.invoke('git:init').then(refresh)}>
          {t('ver.create')}
        </button>
      </>
    );
  }

  const onMain = git.branch === 'main';
  const currentWork = works?.items.find((w) => w.name === git.branch) ?? null;
  const unsaved = git.head === null ? null : lines.length;
  const fresh = head ? newIssues(head, schedule) : [];

  const openSave = async (): Promise<void> => {
    await flush();
    await refresh();
    setNote('');
    setIdentity(null);
    const base = lines.length === 0 ? '' : lines.length === 1 ? lines[0]! : t('ver.defaultMemo', { first: lines[0]!, rest: String(lines.length - 1) });
    setMemo(aiNotes.length > 0 ? `${t('ai.memoPrefix', { summary: aiNotes.join('、') })}${base ? `　${base}` : ''}` : base);
    setDialog('save');
  };
  const doSave = async (): Promise<void> => {
    const r = await window.api.invoke('git:save', { message: memo.trim() || t('ver.saved'), ...(identity ? { identity } : {}) });
    if (r.status === 'identity-required') {
      setIdentity((cur) => cur ?? { name: '', email: '' });
      setNote(t('ver.identity'));
    } else if (r.status === 'ok') {
      setNote('');
      setDialog(null);
      onSaved();
      await refresh();
    } else if (r.status === 'nothing') setNote(t('ver.nothing'));
    else setNote(t('ver.saveFailed', { message: r.message }));
  };
  const openHistory = async (): Promise<void> => {
    setLog(await window.api.invoke('git:log', { limit: 100 }));
    setNote('');
    setDialog('history');
  };
  const restore = async (hash: string): Promise<void> => {
    if (!window.confirm(t('ver.restoreConfirm'))) return;
    const p = parseSchedule(await window.api.invoke('git:filesAt', { hash }));
    if (p.status !== 'ok') {
      setNote(t('ver.restoreFailed'));
      return;
    }
    onRestore(p.schedule);
    setDialog(null);
  };
  const openCompare = async (): Promise<void> => {
    await flush();
    setLog(await window.api.invoke('git:log', { limit: 100 }));
    setCompare({ kind: 'pair', beforeHash: null, afterHash: 'current' });
  };
  const openSync = async (): Promise<void> => {
    await flush();
    setDialog('sync');
  };
  const openDiagnose = (): void => {
    setDiag([]);
    setNote('');
    setDialog('diagnose');
    void window.api.invoke('git:diagnose').then(setDiag);
  };
  const openWorks = async (): Promise<void> => {
    await flush();
    await refresh();
    setNote('');
    setDialog('works');
  };
  // 版の切り替え・作成: 自動保存を済ませてから行い、終わったら日程データを読み直す
  const changeVersion = async (run: () => Promise<{ ok: boolean; message?: string }>): Promise<void> => {
    await flush();
    const r = await run();
    if (!r.ok) {
      setNote(t('work.failed', { message: r.message ?? '' }));
      return;
    }
    setDialog(null);
    setNewName('');
    await onReload();
    await refresh();
  };
  const setRemote = async (): Promise<void> => {
    const r = await window.api.invoke('git:setRemote', { url: remoteUrl.trim() });
    setNote(r.ok ? '' : t('sync.remoteFailed', { message: r.message ?? '' }));
    if (r.ok) {
      setRemoteUrl('');
      setDiag(await window.api.invoke('git:diagnose'));
      await refresh();
    }
  };

  apiRef.current = { openSave: () => void openSave(), openHistory: () => void openHistory(), openCompare: () => void openCompare(), openSync: () => void openSync(), openWorks: () => void openWorks(), openDiagnose };
  const bandText = onMain ? t('work.main') : t('work.band', { name: currentWork?.display ?? git.branch ?? '' });

  return (
    <>
      <button type="button" className={`band ${onMain ? 'main' : 'work'}`} data-testid="branch-band" onClick={() => void openWorks()}>
        {bandText} ▾
      </button>
      <span data-testid="unsaved">{unsaved === null ? t('ver.first') : unsaved > 0 ? t('ver.unsaved', { count: String(unsaved) }) : t('ver.clean')}</span>
      <button type="button" className="primary" data-testid="ver-save" onClick={() => void openSave()}>
        {t('ver.save')}
      </button>
      <MenuButton
        id="ver"
        label={t('menu.ver')}
        entries={[
          { id: 'ver-history', label: t('ver.history'), group: t('menu.ver'), testid: 'ver-history', run: () => void openHistory() },
          { id: 'ver-works', label: t('menu.works'), group: t('menu.ver'), testid: 'ver-works', run: () => void openWorks() },
          ...(git.head !== null
            ? [
                { id: 'ver-compare', label: t('cmp.open'), group: t('menu.ver'), testid: 'ver-compare', run: () => void openCompare() },
                { id: 'ver-sync', label: t(onMain ? 'sync.share' : 'sync.reflect'), group: t('menu.ver'), testid: 'ver-sync', run: () => void openSync() },
              ]
            : []),
        ]}
      />
      {compare ? <CompareDialog target={compare} log={log} current={schedule} onClose={() => setCompare(null)} /> : null}
      {dialog === 'sync' ? (
        <SyncWizard
          mode={onMain ? 'main' : 'work'}
          display={currentWork?.display ?? ''}
          schedule={schedule}
          flush={flush}
          onClose={(reload) => {
            setDialog(null);
            void (reload ? onReload() : Promise.resolve()).then(refresh);
          }}
        />
      ) : null}
      {dialog && dialog !== 'sync' ? (
        <div className="modal-back" onKeyDown={(e) => e.key === 'Escape' && setDialog(null)}>
          <div className="modal" role="dialog" aria-modal="true" data-testid={`dialog-${dialog}`}>
            {dialog === 'save' ? (
              <>
                <h2>{t('ver.saveTitle')}</h2>
                <p>{t('ver.saveBody')}</p>
                <h3>{t('ver.changes')}</h3>
                <ul className="changes">
                  {(lines.length === 0 ? [t('ver.first')] : lines.slice(0, 50)).map((l, i) => (
                    <li key={i}>{l}</li>
                  ))}
                </ul>
                {fresh.length > 0 ? (
                  <>
                    <h3>{t('sync.newIssues')}</h3>
                    <ul className="changes" data-testid="ver-new-issues">
                      {fresh.slice(0, 20).map((i, n) => (
                        <li key={n}>{i.message}</li>
                      ))}
                    </ul>
                  </>
                ) : null}
                <label className="field">
                  <span>{t('ver.memo')}</span>
                  <input data-testid="ver-memo" value={memo} onChange={(e) => setMemo(e.target.value)} />
                </label>
                {identity ? (
                  <>
                    <label className="field">
                      <span>{t('ver.name')}</span>
                      <input data-testid="ver-name" value={identity.name} onChange={(e) => setIdentity({ ...identity, name: e.target.value })} />
                    </label>
                    <label className="field">
                      <span>{t('ver.email')}</span>
                      <input data-testid="ver-email" value={identity.email} onChange={(e) => setIdentity({ ...identity, email: e.target.value })} />
                    </label>
                  </>
                ) : null}
                {note ? <p role="status" data-testid="ver-note">{note}</p> : null}
                <div className="actions">
                  <button type="button" data-testid="ver-do-save" onClick={() => void doSave()}>
                    {t('ver.doSave')}
                  </button>
                  <button type="button" onClick={() => setDialog(null)}>
                    {t('ver.cancel')}
                  </button>
                </div>
              </>
            ) : null}
            {dialog === 'history' ? (
              <>
                <h2>{t('ver.historyTitle')}</h2>
                {log.length === 0 ? <p>{t('ver.historyEmpty')}</p> : null}
                <div className="cmp-filter" data-testid="history-filter">
                  <label>
                    {t('ver.author')}{' '}
                    <select data-testid="history-author" value={logAuthor} onChange={(e) => setLogAuthor(e.target.value)}>
                      <option value="">{t('cmp.all')}</option>
                      {[...new Set(log.map((e) => e.author))].map((a) => (
                        <option key={a}>{a}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    {t('cmp.period')} <input type="date" aria-label={t('cmp.from')} data-testid="history-from" value={logFrom} onChange={(e) => setLogFrom(e.target.value)} /> ～{' '}
                    <input type="date" aria-label={t('cmp.to')} data-testid="history-to" value={logTo} onChange={(e) => setLogTo(e.target.value)} />
                  </label>
                </div>
                <ul className="history">
                  {log
                    .filter((e) => (logAuthor === '' || e.author === logAuthor) && (logFrom === '' || e.date.slice(0, 10) >= logFrom) && (logTo === '' || e.date.slice(0, 10) <= logTo))
                    .map((e) => (
                    <li key={e.hash} data-testid="history-item">
                      <div>
                        <strong>{e.message}</strong>
                      </div>
                      <div className="mut">
                        {new Date(e.date).toLocaleString('ja-JP')}　{e.author}
                      </div>
                      <button type="button" data-testid="history-changes" onClick={() => {
                          setDialog(null);
                          setCompare({ kind: 'commit', hash: e.hash });
                        }}>
                        {t('ver.viewChanges')}
                      </button>{' '}
                      <button type="button" onClick={() => void restore(e.hash)}>
                        {t('ver.restore')}
                      </button>
                    </li>
                  ))}
                </ul>
                {note ? <p role="status">{note}</p> : null}
                <div className="actions">
                  <button type="button" onClick={() => setDialog(null)}>
                    {t('ver.cancel')}
                  </button>
                </div>
              </>
            ) : null}
            {dialog === 'works' ? (
              <>
                <h2>{t('work.listTitle')}</h2>
                <ul className="history" data-testid="works-list">
                  <li data-testid="work-item">
                    <strong className="band-text main">{t('work.main')}</strong> {onMain ? t('work.current') : ''}
                    {!onMain ? (
                      <div>
                        <button type="button" data-testid="switch-main" onClick={() => void changeVersion(() => window.api.invoke('work:switch', { name: 'main' }))}>
                          {t('work.switch')}
                        </button>
                      </div>
                    ) : null}
                  </li>
                  {(works?.items ?? []).filter((w) => !w.archived).map((w) => (
                    <li key={w.name} data-testid="work-item">
                      <strong className="band-text work">{w.display}</strong> {w.name === git.branch ? t('work.current') : ''}
                      <div className="mut">
                        {t('work.ahead', { n: String(w.ahead) })}　{new Date(w.date).toLocaleString('ja-JP')}
                      </div>
                      {w.name !== git.branch ? (
                        <button type="button" data-testid="switch-work" onClick={() => void changeVersion(() => window.api.invoke('work:switch', { name: w.name }))}>
                          {t('work.switch')}
                        </button>
                      ) : null}{' '}
                      {git.hasRemote ? (
                        <span data-testid="work-backup-state" className="mut">
                          {t(w.backup === 'done' ? 'work.backupDone' : w.backup === 'outdated' ? 'work.backupOutdated' : 'work.backupNone')}
                        </span>
                      ) : null}{' '}
                      {w.name === git.branch && git.hasRemote ? (
                        <button
                          type="button"
                          data-testid="work-backup"
                          disabled={w.backup === 'done'}
                          title={t('work.backupHint')}
                          onClick={() =>
                            void window.api.invoke('work:backup').then(async (r) => {
                              setNote(r.ok ? t('work.backupOk') : t('work.backupFailed', { message: r.message ?? '' }));
                              await refresh();
                            })
                          }
                        >
                          {t('work.backup')}
                        </button>
                      ) : null}
                      {w.name !== git.branch ? (
                        <button type="button" data-testid="work-archive" title={t('work.archiveHint')} onClick={() => void window.api.invoke('work:archive', { name: w.name, archived: true }).then(refresh)}>
                          {t('work.archive')}
                        </button>
                      ) : null}
                    </li>
                  ))}
                  {works && works.items.filter((w) => !w.archived).length === 0 ? <li className="mut">{t('work.none')}</li> : null}
                </ul>
                {works && works.items.some((w) => w.archived) ? (
                  <details data-testid="works-archived">
                    <summary>{t('work.archivedTitle', { n: String(works.items.filter((w) => w.archived).length) })}</summary>
                    <ul className="history">
                      {works.items
                        .filter((w) => w.archived)
                        .map((w) => (
                          <li key={w.name} data-testid="work-archived-item">
                            <span>{w.display}</span>{' '}
                            <button type="button" data-testid="work-restore" onClick={() => void window.api.invoke('work:archive', { name: w.name, archived: false }).then(refresh)}>
                              {t('work.restore')}
                            </button>
                          </li>
                        ))}
                    </ul>
                  </details>
                ) : null}
                <h3>{t('work.create')}</h3>
                <p className="mut">{t('work.createHint')}</p>
                <label className="field">
                  <span>{t('work.createLabel')}</span>
                  <input data-testid="work-name" value={newName} onChange={(e) => setNewName(e.target.value)} />
                </label>
                {note ? <p role="alert" data-testid="work-note">{note}</p> : null}
                <div className="actions">
                  <button type="button" data-testid="work-create" disabled={newName.trim() === ''} onClick={() => void changeVersion(() => window.api.invoke('work:create', { display: newName.trim() }))}>
                    {t('work.create')}
                  </button>
                  <button type="button" onClick={() => setDialog(null)}>
                    {t('ver.cancel')}
                  </button>
                </div>
              </>
            ) : null}
            {dialog === 'resume' ? (
              <>
                <h2>{t('resume.title')}</h2>
                <p data-testid="resume-body">{t('resume.body')}</p>
                <div className="actions">
                  <button
                    type="button"
                    data-testid="resume-continue"
                    onClick={() =>
                      void (async () => {
                        await window.api.invoke('git:abortMerge'); // 途中の状態は安全に取りやめ、最初の確認から続ける
                        await window.api.invoke('flow:clear');
                        await refresh();
                        setDialog('sync');
                      })()
                    }
                  >
                    {t('resume.continue')}
                  </button>
                  <button
                    type="button"
                    data-testid="resume-restart"
                    onClick={() =>
                      void (async () => {
                        await window.api.invoke('git:abortMerge');
                        await window.api.invoke('flow:clear');
                        await refresh();
                        setDialog(null);
                      })()
                    }
                  >
                    {t('resume.restart')}
                  </button>
                </div>
              </>
            ) : null}
            {dialog === 'diagnose' ? (
              <>
                <h2>{t('ver.diagTitle')}</h2>
                <ul className="history" data-testid="diag-list">
                  {diag.map((d) => (
                    <li key={d.key}>
                      <strong>{d.ok ? '✓' : '！'} {d.label}</strong>
                      <div className="mut">{d.detail}</div>
                    </li>
                  ))}
                </ul>
                {diag.some((d) => d.key === 'remote' && !d.ok) ? (
                  <>
                    <label className="field">
                      <span>{t('sync.remoteLabel')}</span>
                      <input data-testid="remote-url" placeholder={t('sync.remotePlaceholder')} value={remoteUrl} onChange={(e) => setRemoteUrl(e.target.value)} />
                    </label>
                    {note ? <p role="alert">{note}</p> : null}
                    <button type="button" data-testid="remote-set" disabled={remoteUrl.trim() === ''} onClick={() => void setRemote()}>
                      {t('ver.setRemote')}
                    </button>
                  </>
                ) : null}
                <div className="actions">
                  <button type="button" onClick={() => setDialog(null)}>
                    {t('ver.cancel')}
                  </button>
                </div>
              </>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}
