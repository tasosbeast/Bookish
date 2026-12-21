import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth.js';
import { useResource } from '../hooks/useResource.js';
import { EmptyState, ErrorNotice, Loading, Pagination } from '../components/shared.jsx';

export default function AdminBookRequests() {
  const { user } = useAuth();
  if (!user) return null;
  return <AdminQueue key={user.id} />;
}

function AdminQueue() {
  const [page, setPage] = useState(1);
  const queue = useResource('/admin/book-requests?page=' + page + '&limit=20', 'required');
  if (queue.error?.status === 403) return <div className="container page-space">
    <EmptyState title="Administrator access required" action={<Link className="button secondary" to="/book-requests">My book requests</Link>}>This page is available only to approved administrators.</EmptyState>
  </div>;
  return <div className="container page-space">
    <div className="page-heading">
      <p className="eyebrow">Admin · Catalog demand</p>
      <h1>Book requests<span className="brand-dot">.</span></h1>
      <p className="muted">Requested titles, grouped by demand. Reader identities stay private.</p>
      <Link className="text-button" to="/book-requests">My book requests</Link>
    </div>
    <section className="catalog-section" aria-label="Catalog request queue">
      <div className="section-heading">
        <h2>Request queue</h2>
        <button type="button" className="button secondary" onClick={queue.reload} disabled={queue.loading}>Refresh</button>
      </div>
      {queue.error ? <ErrorNotice error={queue.error} retry={queue.reload} /> : queue.loading ? <Loading /> :
        queue.data?.data.length ? <div className="admin-requests-table-wrap">
          <table className="admin-requests-table">
            <thead><tr><th scope="col">Title</th><th scope="col">Author</th><th scope="col">ISBN-13</th><th scope="col">Readers</th><th scope="col">Status</th></tr></thead>
            <tbody>{queue.data.data.map(row => <tr key={row.requestKey}>
              <th scope="row">{row.title}</th><td>{row.author}</td><td>{row.isbns.length ? row.isbns.join(', ') : 'Not provided'}</td>
              <td>{row.requestCount}</td>
              <td>{row.status === 'available' && row.bookId ? <Link className="text-button" to={'/books/' + row.bookId}>Available</Link> : <span>Pending</span>}</td>
            </tr>)}</tbody>
          </table>
        </div> : <EmptyState title="No book requests yet">New requests will appear here automatically.</EmptyState>}
      {!queue.loading && !queue.error && <Pagination pagination={queue.data?.pagination} onPage={setPage} />}
    </section>
  </div>;
}
