import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AnswerRecord,
  AttachmentRules,
  AttemptKey,
  MatchingSpec,
  Question,
  QuestionGroup,
  StoredFileMeta,
} from '../../types';
import { formatBytes } from '../../core/util/clock';
import { useAutosave } from '../hooks/useAutosave';
import { useService } from '../hooks/useService';
import { Banner } from './common';

/**
 * Rendering and answering one question.
 *
 * Three real question kinds from the backend (`choice`, `written`, `upload`) plus
 * `structured`, which is a group of sibling questions shown together with lettered parts —
 * each part still saves against its own `question_id`.
 *
 * Every input writes to IndexedDB before it reports "Saved": choices immediately, written
 * answers on a short debounce (and on blur, tab-hide and navigation), files as soon as they
 * are picked.
 */

export interface QuestionViewProps {
  attemptKey: AttemptKey;
  item: Question | QuestionGroup;
  answers: Map<number, AnswerRecord>;
  files: StoredFileMeta[];
  mediaFileIds: Record<number, string>;
  rules: AttachmentRules;
  locked: boolean;
  onAnswerChanged: () => void;
}

export function QuestionView(props: QuestionViewProps): JSX.Element {
  const { item } = props;
  if ('parts' in item) {
    return (
      <div className="question stack">
        <div className="row between">
          <h2>Question {item.parts[0]?.number.replace(/[a-z]$/i, '') ?? ''}</h2>
          <span className="weight">
            {item.parts.reduce((sum, p) => sum + p.weight, 0)} marks in total
          </span>
        </div>
        {item.stem ? <div className="stem">{item.stem}</div> : null}
        <div className="stack">
          {item.parts.map((part) => (
            <div className="part" key={part.questionId}>
              <div className="label">{part.partLabel ?? part.number}</div>
              <SingleQuestion {...props} item={part} showHeading={false} />
            </div>
          ))}
        </div>
      </div>
    );
  }
  return <SingleQuestion {...props} item={item} showHeading />;
}

function SingleQuestion({
  attemptKey,
  item,
  answers,
  files,
  mediaFileIds,
  rules,
  locked,
  onAnswerChanged,
  showHeading = true,
}: QuestionViewProps & { item: Question; showHeading?: boolean }): JSX.Element {
  const question = item;
  const answer = answers.get(question.questionId) ?? null;
  const mediaFileId = mediaFileIds[question.questionId] ?? null;

  return (
    <div className="question">
      {/* Inside a structured question the part is already labelled "(a)", so repeating
          "Question 4a" above it would only add noise; the marks still show. */}
      <div className="row between">
        {showHeading ? <h2 style={{ margin: 0 }}>Question {question.number}</h2> : <span />}
        <span className="weight">
          {question.weight} {question.weight === 1 ? 'mark' : 'marks'}
        </span>
      </div>

      <div className="stem">
        {question.text.split('\n').map((line, index) => (
          <p key={index}>{line}</p>
        ))}
        {mediaFileId ? <LocalImage fileId={mediaFileId} alt={`Picture for question ${question.number}`} /> : null}
        {!mediaFileId && question.imageUrl ? (
          <p className="muted">
            A picture for this question could not be saved on this computer. Tell the invigilator.
          </p>
        ) : null}
      </div>

      {question.kind === 'choice' ? (
        <ChoiceInput
          attemptKey={attemptKey}
          question={question}
          answer={answer}
          locked={locked}
          onAnswerChanged={onAnswerChanged}
        />
      ) : null}

      {question.kind === 'written' ? (
        <WrittenDispatch
          attemptKey={attemptKey}
          question={question}
          answer={answer}
          locked={locked}
          onAnswerChanged={onAnswerChanged}
        />
      ) : null}

      {question.kind === 'upload' ? (
        <UploadInput
          attemptKey={attemptKey}
          question={question}
          answer={answer}
          files={files.filter((f) => f.questionId === question.questionId && f.role === 'answer')}
          rules={rules}
          locked={locked}
          onAnswerChanged={onAnswerChanged}
        />
      ) : null}
    </div>
  );
}

// ── Choice ──────────────────────────────────────────────────────────────────

function ChoiceInput({
  attemptKey,
  question,
  answer,
  locked,
  onAnswerChanged,
}: {
  attemptKey: AttemptKey;
  question: Question;
  answer: AnswerRecord | null;
  locked: boolean;
  onAnswerChanged: () => void;
}): JSX.Element {
  const service = useService();
  const [saving, setSaving] = useState(false);
  const selected = answer?.optionId ?? null;

  const choose = useCallback(
    async (optionId: number | null) => {
      setSaving(true);
      await service.saveChoice(attemptKey, question.questionId, optionId);
      setSaving(false);
      onAnswerChanged();
    },
    [attemptKey, onAnswerChanged, question.questionId, service],
  );

  return (
    <>
      <div className="options" role="radiogroup" aria-label={`Answer for question ${question.number}`}>
        {question.options.map((option) => (
          <label className="option" key={option.optionId}>
            <input
              type="radio"
              name={`q-${question.questionId}`}
              value={option.optionId}
              checked={selected === option.optionId}
              disabled={locked}
              onChange={() => void choose(option.optionId)}
            />
            <span>{option.text}</span>
          </label>
        ))}
      </div>
      <div className="row">
        <span className={`autosave ${selected !== null && !saving ? 'saved' : ''}`}>
          {saving ? 'Saving…' : selected !== null ? 'Saved on this computer' : 'Not answered yet'}
        </span>
        {selected !== null && !locked ? (
          <button type="button" className="btn ghost small" onClick={() => void choose(null)}>
            Clear my answer
          </button>
        ) : null}
      </div>
    </>
  );
}

// ── Written questions: which input ─────────────────────────────────────────

interface TextInputProps {
  attemptKey: AttemptKey;
  question: Question;
  answer: AnswerRecord | null;
  locked: boolean;
  onAnswerChanged: () => void;
}

/**
 * Every written-kind question is stored as text, but not every one is typed:
 *  - true/false and AI-generated multiple choice are picked (the word, or the option's key);
 *  - matching is a set of drop-downs stored as a JSON map;
 *  - fill-in-the-blank, short answer, essay and the rest are typed.
 * The server decides which through `inputHint`; a hint this build does not know falls back
 * to the plain box, which is always safe.
 */
function WrittenDispatch(props: TextInputProps): JSX.Element {
  const { question } = props;
  if (question.inputHint === 'boolean') {
    return <TextChoiceInput {...props} choices={BOOLEAN_CHOICES} />;
  }
  if (question.inputHint === 'multiple_choice' && question.options.length > 0) {
    return (
      <TextChoiceInput
        {...props}
        choices={question.options.map((o) => ({
          value: o.key ?? String(o.optionId),
          label: o.key ? `${o.key}. ${o.text}` : o.text,
        }))}
      />
    );
  }
  if (question.inputHint === 'matching' && question.matching) {
    return <MatchingInput {...props} spec={question.matching} />;
  }
  return <WrittenInput {...props} />;
}

// ── Pick one, stored as text (true/false, multiple choice from the AI generator) ──

/**
 * True/false (`questions.type = 4`) and AI-generated multiple choice are marked by the
 * backend as written answers — the model answer is text, not an option row — so this
 * stores the word or the option's key ("True", "B"), not an option id. The server compares
 * it with `ExamGrader`, accepting the key or the option's own text.
 */
const BOOLEAN_CHOICES = [
  { value: 'True', label: 'True' },
  { value: 'False', label: 'False' },
];

function TextChoiceInput({
  attemptKey,
  question,
  answer,
  locked,
  onAnswerChanged,
  choices,
}: TextInputProps & { choices: { value: string; label: string }[] }): JSX.Element {
  const service = useService();
  const [saving, setSaving] = useState(false);
  const selected = (answer?.text ?? '').trim().toLowerCase();

  const choose = useCallback(
    async (value: string) => {
      setSaving(true);
      await service.saveText(attemptKey, question.questionId, value);
      setSaving(false);
      onAnswerChanged();
    },
    [attemptKey, onAnswerChanged, question.questionId, service],
  );

  return (
    <>
      <div
        className="options"
        role="radiogroup"
        aria-label={`Answer for question ${question.number}`}
      >
        {choices.map((choice) => (
          <label className="option" key={choice.value}>
            <input
              type="radio"
              name={`q-${question.questionId}`}
              value={choice.value}
              checked={selected === choice.value.toLowerCase()}
              disabled={locked}
              onChange={() => void choose(choice.value)}
            />
            <span>{choice.label}</span>
          </label>
        ))}
      </div>
      <div className="row">
        <span className={`autosave ${selected !== '' && !saving ? 'saved' : ''}`}>
          {saving ? 'Saving…' : selected !== '' ? 'Saved on this computer' : 'Not answered yet'}
        </span>
        {selected !== '' && !locked ? (
          <button type="button" className="btn ghost small" onClick={() => void choose('')}>
            Clear my answer
          </button>
        ) : null}
      </div>
    </>
  );
}

// ── Matching ────────────────────────────────────────────────────────────────

/** `{"1":"B","2":"A"}` — unanswered items are left out, so a half-done answer still saves. */
export function parseMatching(text: string | null | undefined): Record<string, string> {
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v !== '') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function serializeMatching(map: Record<string, string>): string {
  const keys = Object.keys(map).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (keys.length === 0) return '';
  return JSON.stringify(Object.fromEntries(keys.map((k) => [k, map[k]])));
}

function MatchingInput({
  attemptKey,
  question,
  answer,
  locked,
  onAnswerChanged,
  spec,
}: TextInputProps & { spec: MatchingSpec }): JSX.Element {
  const service = useService();
  const [saving, setSaving] = useState(false);
  const current = useMemo(() => parseMatching(answer?.text), [answer?.text]);
  const done = Object.keys(current).length;

  const pick = useCallback(
    async (itemKey: string, choiceKey: string) => {
      const next = { ...current };
      if (choiceKey === '') delete next[itemKey];
      else next[itemKey] = choiceKey;
      setSaving(true);
      await service.saveText(attemptKey, question.questionId, serializeMatching(next));
      setSaving(false);
      onAnswerChanged();
    },
    [attemptKey, current, onAnswerChanged, question.questionId, service],
  );

  return (
    <>
      <div className="matching" role="group" aria-label={`Matching for question ${question.number}`}>
        <div className="matching-head" aria-hidden="true">
          <span>Column A</span>
          <span>Your answer</span>
          <span>Column B</span>
        </div>
        {Array.from({ length: Math.max(spec.items.length, spec.choices.length) }, (_, i) => {
          const item = spec.items[i];
          const choice = spec.choices[i];
          return (
            <div className="matching-row" key={i}>
              <div className="matching-cell a">
                {item ? (
                  <label htmlFor={`q-${question.questionId}-${item.key}`}>
                    <strong>{item.key}.</strong> {item.text}
                  </label>
                ) : null}
              </div>
              <div className="matching-cell mid">
                {item ? (
                  <select
                    id={`q-${question.questionId}-${item.key}`}
                    aria-label={`Answer for ${item.key}`}
                    className={current[item.key] ? 'filled' : ''}
                    value={current[item.key] ?? ''}
                    disabled={locked}
                    onChange={(event) => void pick(item.key, event.target.value)}
                  >
                    <option value="">—</option>
                    {spec.choices.map((c) => (
                      <option key={c.key} value={c.key}>
                        {c.key}
                      </option>
                    ))}
                  </select>
                ) : null}
              </div>
              <div className="matching-cell b">
                {choice ? (
                  <span>
                    <strong>{choice.key}.</strong> {choice.text}
                  </span>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
      <div className="row">
        <span className={`autosave ${done > 0 && !saving ? 'saved' : ''}`}>
          {saving
            ? 'Saving…'
            : done > 0
              ? `${done} of ${spec.items.length} matched · saved on this computer`
              : 'Not answered yet'}
        </span>
      </div>
    </>
  );
}

// ── Written ─────────────────────────────────────────────────────────────────

function WrittenInput({
  attemptKey,
  question,
  answer,
  locked,
  onAnswerChanged,
}: {
  attemptKey: AttemptKey;
  question: Question;
  answer: AnswerRecord | null;
  locked: boolean;
  onAnswerChanged: () => void;
}): JSX.Element {
  const service = useService();
  const maxChars = question.maxChars ?? 4000;
  const [text, setText] = useState(answer?.text ?? '');
  const lastLoaded = useRef(answer?.revision ?? 0);

  // Re-sync only when the stored answer changed underneath us (e.g. after a reload),
  // never while the student is typing.
  useEffect(() => {
    const revision = answer?.revision ?? 0;
    if (revision !== lastLoaded.current) {
      lastLoaded.current = revision;
      setText(answer?.text ?? '');
    }
  }, [answer]);

  const autosave = useAutosave<string>(async (value) => {
    const ok = await service.saveText(attemptKey, question.questionId, value);
    onAnswerChanged();
    return ok;
  });

  return (
    <>
      <div className="field">
        <label htmlFor={`q-${question.questionId}`} className="sr-only">
          Your answer to question {question.number}
        </label>
        <textarea
          id={`q-${question.questionId}`}
          value={text}
          maxLength={maxChars}
          rows={
            question.inputHint === 'fill_blank'
              ? 1
              : question.inputHint === 'short_text'
                ? 2
                : question.inputHint === 'long_text'
                  ? 12
                  : 6
          }
          disabled={locked}
          spellCheck={false}
          placeholder={locked ? '' : 'Type your answer here…'}
          onChange={(event) => {
            setText(event.target.value);
            autosave.push(event.target.value);
          }}
          onBlur={() => void autosave.flush()}
        />
      </div>
      <div className="row between">
        <span className={`autosave ${autosave.state === 'saved' ? 'saved' : ''}`}>
          {autosave.state === 'pending'
            ? 'Saving…'
            : autosave.state === 'saved'
              ? 'Saved on this computer'
              : autosave.state === 'error'
                ? 'Could not save — tell the invigilator'
                : text
                  ? 'Saved on this computer'
                  : 'Not answered yet'}
        </span>
        <span className="muted" style={{ fontSize: '0.85rem' }}>
          {text.length} / {maxChars}
        </span>
      </div>
    </>
  );
}

// ── Upload ──────────────────────────────────────────────────────────────────

function UploadInput({
  attemptKey,
  question,
  files,
  rules,
  locked,
  onAnswerChanged,
}: {
  attemptKey: AttemptKey;
  question: Question;
  answer: AnswerRecord | null;
  files: StoredFileMeta[];
  rules: AttachmentRules;
  locked: boolean;
  onAnswerChanged: () => void;
}): JSX.Element {
  const service = useService();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const accept = useMemo(() => rules.allowedMime.join(','), [rules.allowedMime]);
  const full = files.length >= rules.maxFilesPerQuestion;

  const add = useCallback(
    async (fileList: FileList | null) => {
      if (!fileList || fileList.length === 0) return;
      setBusy(true);
      setError(null);
      for (const file of Array.from(fileList)) {
        const result = await service.addAnswerFile(attemptKey, question.questionId, file);
        if (!result.ok) {
          setError(result.reason);
          break;
        }
      }
      setBusy(false);
      if (inputRef.current) inputRef.current.value = '';
      onAnswerChanged();
    },
    [attemptKey, onAnswerChanged, question.questionId, service],
  );

  const remove = useCallback(
    async (fileId: string) => {
      setBusy(true);
      await service.removeAnswerFile(attemptKey, question.questionId, fileId);
      setBusy(false);
      onAnswerChanged();
    },
    [attemptKey, onAnswerChanged, question.questionId, service],
  );

  return (
    <div className="stack tight">
      {!rules.enabled ? (
        <Banner tone="warn">This exam does not accept attachments.</Banner>
      ) : (
        <>
          <div className="field">
            <label htmlFor={`file-${question.questionId}`}>
              Attach your answer ({files.length} of {rules.maxFilesPerQuestion})
            </label>
            <input
              id={`file-${question.questionId}`}
              ref={inputRef}
              type="file"
              accept={accept}
              multiple={rules.maxFilesPerQuestion > 1}
              capture="environment"
              disabled={locked || full || busy}
              onChange={(event) => void add(event.target.files)}
            />
            <span className="help">
              {rules.allowedMime.join(', ')} · up to {formatBytes(rules.maxFileBytes)} each. Files
              stay on this computer until the internet is back.
            </span>
          </div>

          {error ? <Banner tone="danger">{error}</Banner> : null}

          <div className="attachments">
            {files.map((file) => (
              <AttachmentRow
                key={file.fileId}
                file={file}
                locked={locked || busy}
                onRemove={() => void remove(file.fileId)}
              />
            ))}
            {files.length === 0 ? <span className="muted">Nothing attached yet.</span> : null}
          </div>
        </>
      )}
    </div>
  );
}

function AttachmentRow({
  file,
  locked,
  onRemove,
}: {
  file: StoredFileMeta;
  locked: boolean;
  onRemove: () => void;
}): JSX.Element {
  const isImage = file.mimeType.startsWith('image/');
  return (
    <div className="attachment">
      {isImage ? <LocalImage fileId={file.fileId} alt={file.name} thumb /> : <span aria-hidden="true">📄</span>}
      <span className="name">
        {file.name}
        <br />
        <span className="muted" style={{ fontSize: '0.85rem' }}>
          {formatBytes(file.size)} · saved on this computer
        </span>
      </span>
      {!locked ? (
        <button type="button" className="btn secondary small" onClick={onRemove}>
          Remove
        </button>
      ) : null}
    </div>
  );
}

/**
 * Renders an image out of the local file store. Object URLs are revoked on unmount so a
 * long exam with many pictures does not leak memory on a lab machine.
 */
export function LocalImage({
  fileId,
  alt,
  thumb,
}: {
  fileId: string;
  alt: string;
  thumb?: boolean;
}): JSX.Element | null {
  const service = useService();
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    let revoked = false;
    let created: string | null = null;
    void service.fileUrl(fileId).then((next) => {
      if (revoked) {
        if (next) URL.revokeObjectURL(next);
        return;
      }
      created = next;
      setUrl(next);
    });
    return () => {
      revoked = true;
      if (created) URL.revokeObjectURL(created);
    };
  }, [fileId, service]);

  if (!url) return null;
  return <img src={url} alt={alt} style={thumb ? undefined : { maxWidth: '100%' }} />;
}
