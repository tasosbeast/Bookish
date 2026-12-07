import { useId, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { ErrorNotice, Icon, statuses } from './shared.jsx';
import { useDraftValue } from '../hooks/useDraftValue.js';

function getLocalDateString() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function ShelfForm({ personal, onSaved, onSaveStart }) {
  const id = useId();
  const hasShelfStatus = Boolean(personal.shelf?.status);
  const [status, setStatus] = useDraftValue(personal.shelf?.status ?? 'want_to_read');
  const today = getLocalDateString();
  const [finishedOn, setFinishedOn] = useDraftValue(personal.shelf?.finishedOn ?? today);
  const propRating = personal.shelf?.userRating != null ? Number(personal.shelf.userRating) : null;
  const [savedRating, setSavedRating] = useState({ source: propRating, value: propRating });
  let confirmedRating = savedRating.value;
  if (savedRating.source !== propRating) {
    confirmedRating = propRating;
    setSavedRating({ source: propRating, value: propRating });
  }
  const confirmedRatingRef = useRef(confirmedRating);
  // eslint-disable-next-line react-hooks/refs -- save reads the rating confirmed during this render
  confirmedRatingRef.current = confirmedRating;

  const [rating, setRating] = useDraftValue(propRating != null ? String(propRating) : '');
  const hasReview = Boolean(personal.review);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  async function save(event) {
    event.preventDefault(); setBusy(true); setError(null); onSaveStart?.();
    const previousStatus = personal.shelf?.status;
    const isTransitionToRead = previousStatus !== 'read' && status === 'read';
    const currentRating = rating ? Number(rating) : null;
    const ratingChanged = currentRating !== confirmedRatingRef.current;
    try {
      const body = { bookId: personal.bookId, status };
      if (status === 'read') {
        body.finishedOn = finishedOn || today;
      }
      if (ratingChanged) {
        if (currentRating !== null) {
          body.userRating = currentRating;
        } else if (!hasReview) {
          body.userRating = null;
        }
      }
      if (hasReview && body.userRating === null) {
        delete body.userRating;
      }
      const result = await api('/user-books', { method: 'POST', auth: 'required', body });
      const persistedRating = result?.data?.userRating !== undefined
        ? result.data.userRating
        : (body.userRating !== undefined ? body.userRating : confirmedRatingRef.current);
      confirmedRatingRef.current = persistedRating;
      setSavedRating(prev => ({ ...prev, value: persistedRating }));
      const statusLabel = statuses.find(([value]) => value === status)?.[1] ?? status;
      onSaved(`Added to ${statusLabel}.`, { scrollToReview: isTransitionToRead });
    } catch (error) { setError(error); } finally { setBusy(false); }
  }
  async function remove() {
    if (!window.confirm('Remove this book from My Books?')) return;
    setBusy(true); setError(null);
    try {
      await api(`/user-books/${personal.bookId}`, { method: 'DELETE', auth: 'required' });
      onSaved('This book has been removed from My Books.', { shelf: true });
    } catch (error) { setError(error); } finally { setBusy(false); }
  }
  return (
    <form onSubmit={save} className="reading-form">
      <fieldset disabled={busy}>
        <legend className="form-title">Your reading journey</legend>
        <div className="form-grid">
          <div>
            <label htmlFor={`${id}-status`}>Reading status</label>
            <select id={`${id}-status`} value={status} onChange={event => setStatus(event.target.value)}>
              {statuses.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor={`${id}-rating`}>Rating</label>
            <select
              id={`${id}-rating`}
              className="shelf-rating"
              value={rating}
              onChange={event => setRating(event.target.value)}
            >
              <option value="" disabled={hasReview}>No rating</option>
              {[1, 2, 3, 4, 5].map(value => (
                <option key={value} value={value}>
                  {value} {value === 1 ? 'star' : 'stars'}
                </option>
              ))}
            </select>
            {hasReview && (
              <p className="field-help">Your rating cannot be removed while a review exists.</p>
            )}
          </div>
          {status === 'read' && (
            <div>
              <label htmlFor={`${id}-finished-on`}>Date finished</label>
              <input
                type="date"
                id={`${id}-finished-on`}
                value={finishedOn || today}
                max={today}
                onChange={event => setFinishedOn(event.target.value)}
              />
            </div>
          )}
        </div>
        <ErrorNotice error={error} />
        <div className="reading-actions">
          <button className="button" type="submit">
            {busy ? 'Saving…' : hasShelfStatus ? 'Save changes' : 'Add to my books'}
            <Icon name="check" size={17} />
          </button>
          {hasShelfStatus && (
            <button className="text-button danger-button" type="button" onClick={remove}>
              Remove from My Books
            </button>
          )}
        </div>
      </fieldset>
    </form>
  );
}

export function ReviewForm({ personal, onSaved }) {
  const id = useId();
  const [rating, setRating] = useDraftValue((personal.review?.rating ?? personal.shelf?.userRating)?.toString() ?? '');
  const [text, setText] = useDraftValue(personal.review?.reviewText ?? '');
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState('');
  async function save(event) {
    event.preventDefault(); setBusy('save'); setError(null); setNotice('');
    try {
      const result = await api('/reviews', { method: 'POST', auth: 'required', body: { bookId: personal.bookId, rating: Number(rating), reviewText: text.trim() || null } });
      setText(result.data.reviewText ?? '');
      setNotice('Your review has been saved.');
      onSaved(null);
    } catch (error) { setError(error); } finally { setBusy(null); }
  }
  async function remove() {
    if (!window.confirm('Delete your review? Your rating will remain.')) return;
    setBusy('delete'); setError(null); setNotice('');
    try {
      await api(`/reviews/${personal.review.id}`, { method: 'DELETE', auth: 'required' });
      setText('');
      setNotice('Your review has been deleted. Your rating remains.');
      onSaved(null, { reviewId: personal.review.id });
    } catch (error) { setError(error); } finally { setBusy(null); }
  }
  return <form onSubmit={save} className="review-form"><fieldset disabled={Boolean(busy)}><legend className="form-title">{personal.review ? 'Your review' : 'What stayed with you?'}</legend><p className="muted small">Share a few words with the next reader.</p><label htmlFor={`${id}-stars`}>Review rating</label><select className="review-rating" id={`${id}-stars`} value={rating} required onChange={event => setRating(event.target.value)}><option value="" disabled>Choose a rating</option>{[1, 2, 3, 4, 5].map(value => <option key={value} value={value}>{value} {value === 1 ? 'star' : 'stars'}</option>)}</select><label htmlFor={`${id}-review`}>Your thoughts <span className="optional">(optional)</span></label><textarea id={`${id}-review`} value={text} maxLength={10000} rows={5} onChange={event => setText(event.target.value)} placeholder="A sentence, a feeling, a reason to read it…" />{notice && <p className="success-notice" role="status"><Icon name="check" size={18} />{notice}</p>}<ErrorNotice error={error} />{personal.review && <p className="field-help">Deleting your review keeps your rating.</p>}<div className="reading-actions"><button className="button secondary" type="submit">{busy === 'save' ? 'Saving…' : 'Save review'}</button>{personal.review && <button className="text-button danger-button" type="button" onClick={remove}>{busy === 'delete' ? 'Deleting…' : 'Delete review'}</button>}</div></fieldset></form>;
}
