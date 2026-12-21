import { useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth.js';
import { useResource } from '../hooks/useResource.js';
import { api } from '../lib/api.js';
import { EmptyState, ErrorNotice, Loading, Pagination } from '../components/shared.jsx';

export default function BookRequests() {
  const { user } = useAuth();
  const [params] = useSearchParams();
  if (!user) return null;
  return <ReaderRequests key={user.id + ':' + (params.get('title') ?? '')} initialTitle={(params.get('title') ?? '').slice(0, 200)} />;
}

function ReaderRequests({ initialTitle }) {
  const [title, setTitle] = useState(initialTitle);
  const [author, setAuthor] = useState('');
  const [isbn, setIsbn] = useState('');
  const [page, setPage] = useState(1);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState(null);
  const inFlight = useRef(false);
  const requests = useResource('/book-requests?page=' + page + '&limit=20', 'required');
  const adminAccess = useResource('/admin/access', 'required');

  async function submit(event) {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    setNotice('');
    try {
      const result = await api('/book-requests', {
        auth: 'required', method: 'POST',
        body: { title: title.trim(), author: author.trim(), ...(isbn.trim() && { isbn: isbn.trim() }) },
      });
      setNotice(result.data.status === 'available' ? 'This book is available in Bookish.' : 'Request saved.');
      setTitle(''); setAuthor(''); setIsbn('');
      setPage(1); requests.reload();
    } catch (err) {
      setError(err);
    } finally { inFlight.current = false; setBusy(false); }
  }

  return <div className="container page-space book-requests-page">
    <div className="page-heading">
      <p className="eyebrow">Help us grow the bookshelf</p>
      <h1>My book requests<span className="brand-dot">.</span></h1>
      <p className="muted">Can&apos;t find a book? Request it and check here when it becomes available.</p>
      {adminAccess.data?.admin === true && !adminAccess.error && <Link className="text-button" to="/admin/book-requests">Admin request queue</Link>}
    </div>
    <form id="book-request-form" className="book-request-form" onSubmit={submit}>
      <h2 className="form-title">Request a book</h2>
      <label htmlFor="request-title">Title</label>
      <input id="request-title" required maxLength={200} disabled={busy} value={title} onChange={event => setTitle(event.target.value)} />
      <label htmlFor="request-author">Author</label>
      <input id="request-author" required maxLength={200} disabled={busy} value={author} onChange={event => setAuthor(event.target.value)} />
      <label htmlFor="request-isbn">ISBN-13 (optional)</label>
      <input id="request-isbn" maxLength={32} inputMode="numeric" disabled={busy} value={isbn} onChange={event => setIsbn(event.target.value)} />
      <button type="submit" className="button" disabled={busy || !title.trim() || !author.trim()}>{busy ? 'Saving request.' : 'Submit request'}</button>
      {notice && <p role="status">{notice}</p>}
      {error && <ErrorNotice error={error} />}
    </form>
    <section aria-labelledby="book-requests-heading" className="catalog-section">
      <h2 id="book-requests-heading">Your requests</h2>
      {requests.error ? <ErrorNotice error={requests.error} retry={requests.reload} /> : requests.loading ? <Loading /> :
        requests.data?.data.length ? <ul className="book-request-list">
          {requests.data.data.map(entry => <li key={entry.id}>
            <div><h3>{entry.title}</h3><p className="muted">{entry.author}</p>{entry.isbn && <p className="muted small">ISBN: {entry.isbn}</p>}</div>
            {entry.status === 'available' && entry.bookId ? <Link className="button secondary" to={'/books/' + entry.bookId}>Available · View book</Link> : <span className="muted">Pending</span>}
          </li>)}
        </ul> : <EmptyState title="No requests yet">Requested books will appear here.</EmptyState>}
      {!requests.loading && !requests.error && <Pagination pagination={requests.data?.pagination} onPage={setPage} />}
    </section>
  </div>;
}
