import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Check, CheckCheck, Clock3, Download, FileText, Loader2, Settings2, ShieldCheck, Sparkles, Target, Trash2, WandSparkles, X } from 'lucide-react';
import BrandMark from './BrandMark';
import DiffView from './DiffView';
import { OllamaService } from '../OllamaService';
import { createGenerationRequest } from '../../electron/generation';
import { toneLabels } from '../writing';
import { writingMetrics } from '../writing-metrics';
import { createReviewChanges, applyReviewChanges } from '../grammar-review';
import { audienceLabels, defaultWritingGoals, formalityLabels, sanitizeWritingGoals } from '../writing-goals';
import { downloadTextDocument } from '../text-document';

export const DRAFT_STORAGE_KEY = 'ai-editor-writing-draft-v1';

function readDraft() {
    try {
        const saved = JSON.parse(window.localStorage.getItem(DRAFT_STORAGE_KEY) ?? '{}');
        return { title: typeof saved.title === 'string' ? saved.title : '', text: typeof saved.text === 'string' ? saved.text : '', goals: sanitizeWritingGoals(saved.goals) };
    } catch { return { title: '', text: '', goals: { ...defaultWritingGoals } }; }
}

const actions = [
    { id: 'grammar', label: 'Review writing', detail: 'Grammar & spelling', Icon: CheckCheck },
    { id: 'improve', label: 'Improve clarity', detail: 'Flow & readability', Icon: Sparkles },
    { id: 'concise', label: 'Make concise', detail: 'Keep the essentials', Icon: FileText },
    { id: 'professional', label: 'Professional', detail: 'Polish your message', Icon: WandSparkles }
];

export default function WritingEditor({ config }) {
    const [draft, setDraft] = useState(readDraft);
    const [saveStatus, setSaveStatus] = useState('Saved on this device');
    const [tone, setTone] = useState(config.preferences?.tone ?? 'neutral');
    const [instruction, setInstruction] = useState('');
    const [result, setResult] = useState(null);
    const [generating, setGenerating] = useState(false);
    const [notice, setNotice] = useState('');
    const [exporting, setExporting] = useState(false);
    const [preview, setPreview] = useState('after');
    const [dismissed, setDismissed] = useState([]);
    const [accepted, setAccepted] = useState([]);
    const [clearPending, setClearPending] = useState(false);
    const [undoDraft, setUndoDraft] = useState(null);
    const version = useRef(0);
    const active = useRef(false);
    const currentText = useRef(draft.text);
    const metrics = useMemo(() => writingMetrics(draft.text), [draft.text]);
    const changes = useMemo(() => result?.complete ? createReviewChanges(result.source, result.text) : [], [result]);
    const visibleChanges = changes.filter(change => !dismissed.includes(change.id) && !accepted.includes(change.id));
    const reviewedText = result?.complete
        ? applyReviewChanges(result.source, changes, [...accepted, ...visibleChanges.map(change => change.id)])
        : result?.text;
    const tooLong = draft.text.length > 20_000;
    useEffect(() => {
        try {
            if (!draft.title && !draft.text && draft.goals.audience === 'general'
                && draft.goals.formality === 'neutral') window.localStorage.removeItem(DRAFT_STORAGE_KEY);
            else window.localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
            setSaveStatus('Saved on this device');
        } catch { setSaveStatus('Draft could not be saved. Keep a copy before closing.'); }
    }, [draft]);

    useEffect(() => () => {
        version.current += 1;
        if (active.current) window.electronAPI?.cancelGeneration?.();
    }, []);

    function invalidate() {
        version.current += 1;
        if (active.current) window.electronAPI?.cancelGeneration?.();
        active.current = false;
        setGenerating(false);
        setResult(null);
        setDismissed([]);
        setAccepted([]);
    }

    function updateText(text) {
        invalidate();
        setUndoDraft(null);
        currentText.current = text;
        setDraft(current => ({ ...current, text }));
        setNotice('');
        setClearPending(false);
    }

    function updateGoals(patch) {
        invalidate();
        setDraft(current => ({ ...current, goals: sanitizeWritingGoals({ ...current.goals, ...patch }) }));
        setNotice('Writing goals saved. Your next writing action will use them.');
    }

    async function exportText() {
        if (exporting || !draft.text) return;
        const snapshot = { title: draft.title, text: draft.text };
        setExporting(true);
        setNotice('');
        try {
            const desktop = window.electronAPI;
            if (desktop && !desktop.exportText) throw new Error('Restart AI Editor to enable document export.');
            const saved = desktop ? await desktop.exportText(snapshot) : downloadTextDocument(snapshot);
            setNotice(saved.canceled ? 'Export cancelled. No file saved.'
                : `Exported document snapshot as ${saved.fileName}.`);
        } catch (error) {
            setNotice(error.message || 'Could not export the document. Choose another location and try again.');
        } finally { setExporting(false); }
    }

    async function generate(action, requestedTone = tone) {
        if (active.current || !draft.text.trim() || tooLong) return;
        const source = draft.text;
        const request = ++version.current;
        active.current = true;
        setGenerating(true);
        setNotice('');
        setDismissed([]);
        setAccepted([]);
        setUndoDraft(null);
        setPreview('after');
        setResult({ source, text: '', action, complete: false });
        const isCurrent = () => request === version.current && currentText.current === source;
        try {
            const desktop = window.electronAPI;
            const answer = desktop?.generateStream
                ? await desktop.generateStream(action, source, requestedTone, instruction, 'English', chunk => {
                    if (isCurrent()) setResult(value => ({ ...value, text: value.text + chunk }));
                }, draft.goals)
                : await (() => {
                    const prompt = createGenerationRequest(config, action, source, requestedTone, instruction, 'English', draft.goals);
                    return new OllamaService(config.url).generateSuggestion(config.model, prompt.prompt, prompt.system);
                })();
            if (!isCurrent()) return;
            if (typeof answer !== 'string' || !answer.trim()) throw new Error('The model returned an empty suggestion. Try again.');
            setResult({ source, text: answer, action, complete: true });
        } catch (error) {
            if (!isCurrent()) return;
            setResult(null);
            setNotice(error.message || 'Could not reach Ollama. Check your model and connection in Settings.');
        } finally {
            if (isCurrent()) { active.current = false; setGenerating(false); }
        }
    }

    function apply(ids) {
        // Changes always refer to the reviewed source, so earlier accepted edits are
        // reapplied together with the new ones and the other suggestions stay valid.
        if (!result?.complete || currentText.current !== applyReviewChanges(result.source, changes, accepted)) {
            invalidate();
            setNotice('Your draft changed. Review it again before applying suggestions.');
            return;
        }
        try {
            const nextAccepted = [...accepted, ...ids];
            const next = applyReviewChanges(result.source, changes, nextAccepted);
            const remaining = visibleChanges.length - ids.length;
            if (remaining > 0) {
                currentText.current = next;
                setDraft(current => ({ ...current, text: next }));
                setAccepted(nextAccepted);
                setClearPending(false);
                setNotice(`Change accepted. ${remaining} left to review.`);
            } else {
                updateText(next);
                setNotice('Applied to this document. Review again for more suggestions.');
            }
            setUndoDraft({ text: draft.text, accepted: remaining > 0 ? accepted : null });
        } catch (error) { setNotice(error.message); }
    }

    function undoApply() {
        const previous = undoDraft;
        if (previous.accepted && result?.complete) {
            currentText.current = previous.text;
            setDraft(current => ({ ...current, text: previous.text }));
            setAccepted(previous.accepted);
            setUndoDraft(null);
        } else updateText(previous.text);
        setNotice('Last applied edit undone.');
    }

    function clearDraft() {
        updateText('');
        setDraft({ title: '', text: '', goals: { ...defaultWritingGoals } });
        setClearPending(false);
        setNotice('Draft cleared from this device.');
    }

    return (
        <main className="writing-workspace">
            <header className="writing-topbar">
                <a className="writing-brand" href="#editor"><BrandMark /><span>AI Editor<small>Your writing workspace</small></span></a>
                <div className="writing-topbar-actions"><span className="writing-device"><ShieldCheck size={14} /> Device draft</span><button className="writing-export" onClick={exportText} disabled={exporting || !draft.text}><Download size={15} />{exporting ? 'Exporting…' : 'Export .txt'}</button><a href="#settings" aria-label="Open settings" onClick={event => { if (window.electronAPI?.openSettings) { event.preventDefault(); window.electronAPI.openSettings(); } }}><Settings2 size={17} /> Settings</a></div>
            </header>
            <div className="writing-layout">
                <section className="writing-document-area" aria-label="Document">
                    <div className="writing-document-heading"><span><FileText size={14} /> MY DOCUMENT</span><span role="status" className={saveStatus.startsWith('Draft') ? 'writing-save-error' : ''}>{saveStatus}</span></div>
                    <article className="writing-paper">
                        <input aria-label="Document title" className="writing-title" placeholder="Untitled document" maxLength={160} value={draft.title} onChange={event => setDraft(current => ({ ...current, title: event.target.value }))} />
                        <div className="writing-paper-rule" />
                        <textarea aria-label="Document text" className="writing-draft" placeholder={'A little space for your next big idea.\n\nStart writing, or paste a draft to make it clearer.'} value={draft.text} onChange={event => updateText(event.target.value)} spellCheck />
                        {!draft.text && <div className="writing-empty-tip"><Sparkles size={16} /><span>Make it yours. Suggestions are ready when you are.</span></div>}
                    </article>
                    <footer className="writing-document-footer"><span>{metrics.words} words <i /> {metrics.characters} characters</span><span><Clock3 size={13} /> {metrics.readingTime} read</span></footer>
                    <div className="writing-privacy"><ShieldCheck size={14} /><p>Your draft is saved in this app’s local storage, without encryption. Writing actions send the document to your configured Ollama server. <strong>{config.url}</strong></p></div>
                    <div className="writing-clear">
                        {undoDraft && <button onClick={undoApply}>Undo last apply</button>}
                        {clearPending ? <><span>Delete this saved draft?</span><button onClick={clearDraft}>Clear permanently</button><button onClick={() => setClearPending(false)}>Keep draft</button></> : <button disabled={!draft.text && !draft.title} onClick={() => setClearPending(true)}><Trash2 size={13} /> Clear draft</button>}
                    </div>
                </section>
                <aside className="writing-assistant" aria-label="Writing assistant">
                    <div className="writing-assistant-heading"><span className="writing-assistant-icon"><CheckCheck size={21} /></span><div><h1>Review suggestions</h1><p>Improve your writing, one edit at a time.</p></div>{changes.length > 0 && <span className="writing-suggestion-count" aria-label={`${visibleChanges.length} remaining suggestions`}>{visibleChanges.length}</span>}</div>
                    <div className="writing-stat-grid"><div><strong>{metrics.words}</strong><span>Words</span></div><div><strong>{metrics.sentences}</strong><span>Sentences*</span></div><div><strong>{metrics.paragraphs}</strong><span>Paragraphs</span></div></div>
                    <p className="writing-stat-note">*Estimated from punctuation · reading at 200 words/min</p>
                    <details className="writing-goals">
                        <summary><Target size={14} />Writing goals<span>{audienceLabels[draft.goals.audience]} · {formalityLabels[draft.goals.formality]}</span></summary>
                        <div className="writing-goal-fields">
                            <label>Audience<select aria-label="Writing goal audience" disabled={generating} value={draft.goals.audience} onChange={event => updateGoals({ audience: event.target.value })}>{Object.entries(audienceLabels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
                            <label>Formality<select aria-label="Writing goal formality" disabled={generating} value={draft.goals.formality} onChange={event => updateGoals({ formality: event.target.value })}>{Object.entries(formalityLabels).map(([value, label]) => <option value={value} key={value}>{label}</option>)}</select></label>
                        </div>
                        <p>Saved with this draft. Goals guide your next writing action; formality sets the register.</p>
                    </details>
                    <details className="writing-action-section" open={!result}><summary>Writing actions & tone</summary><div className="writing-action-grid">{actions.map(({ id, label, detail, Icon }) => <button key={id} disabled={generating || !draft.text.trim() || tooLong} onClick={() => generate(id)}><Icon size={17} /><span>{label}<small>{detail}</small></span><ArrowRight size={13} /></button>)}</div>
                        <div className="tone-shortcuts" aria-label="Editor one-click tone rewrites"><span>Sound more</span>{[['friendly', 'Friendly'], ['formal', 'Formal'], ['confident', 'Confident']].map(([value, label]) => <button key={value} disabled={generating || !draft.text.trim() || tooLong} onClick={() => { setTone(value); generate('improve', value); }}>{label}</button>)}</div>
                        <label className="writing-tone">Writing tone<select aria-label="Editor writing tone" disabled={generating} value={tone} onChange={event => setTone(event.target.value)}>{Object.entries(toneLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
                        <label className="writing-instruction">Additional direction <span>optional</span><input aria-label="Editor writing instruction" disabled={generating} placeholder="e.g. Keep it warm and direct" maxLength={500} value={instruction} onChange={event => setInstruction(event.target.value)} /></label>
                    </details>
                    {tooLong && <p className="writing-alert" role="alert">Writing actions support up to 20,000 characters. Shorten this document to request a review.</p>}
                    {notice && <p className="writing-alert" role="status">{notice}</p>}
                    {result ? <section className="writing-review" aria-label="Suggested revision">
                        <div className="writing-review-heading"><h2>{generating ? 'Working on your draft…' : result.text === result.source ? 'No changes suggested' : visibleChanges.length ? 'Suggested revision' : accepted.length ? 'Review complete' : 'All changes dismissed'}</h2>{generating ? <button aria-label="Cancel editor generation" onClick={() => { invalidate(); setNotice('Generation cancelled.'); }}><X size={16} /></button> : <button onClick={() => { invalidate(); setNotice('Suggestions discarded. Your draft is unchanged.'); }}>Discard</button>}</div>
                        {generating && <p className="writing-working" role="status"><Loader2 size={16} className="loader" /> {window.electronAPI ? 'Receiving your model’s suggestion' : 'Waiting for your Ollama server'}</p>}
                        {result.text && <><div className="writing-preview-tabs" role="group" aria-label="Revision preview">{['after', 'before', 'changes'].map(mode => <button key={mode} aria-pressed={preview === mode} onClick={() => setPreview(mode)}>{mode[0].toUpperCase() + mode.slice(1)}</button>)}</div>{preview === 'changes' ? <DiffView originalText={result.source} correctedText={reviewedText} /> : <pre className="writing-clean-preview">{preview === 'before' ? result.source : reviewedText}</pre>}</>}
                        {result.complete && changes.length > 0 && <>
                            <div className="writing-change-heading">
                                <button disabled={!visibleChanges.length} className="writing-apply" onClick={() => apply(visibleChanges.map(change => change.id))}><Check size={14} /> Apply to document</button>
                            </div>
                            <details className="writing-individual-review">
                                <summary>Choose individual changes</summary>
                                <div className="writing-change-list">{visibleChanges.map(change => <article className="writing-change" key={change.id}>
                                    <div><del>{change.original || '(insert)'}</del><ArrowRight size={12} /><ins>{change.replacement || '(remove)'}</ins></div>
                                    <footer><button onClick={() => apply([change.id])}><Check size={14} />Accept change</button><button onClick={() => setDismissed(current => [...current, change.id])}>Dismiss change</button></footer>
                                </article>)}</div>
                            </details>
                        </>}
                        <p className="writing-review-note">Model suggestions may change meaning. Review before applying. Accepting a change updates only this document.</p>
                    </section> : <section className="writing-ready"><span><CheckCheck size={23} /></span><h2>Ready when you are</h2><p>Choose a writing action to review your draft. You decide which changes to keep.</p><small>Powered by your configured Ollama model<br /><strong>{config.model}</strong></small></section>}
                </aside>
            </div>
        </main>
    );
}
