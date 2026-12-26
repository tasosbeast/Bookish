import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth.js';
import { useResource } from '../hooks/useResource.js';
import { Cover, CoverCredit, Rating, Genres, Icon, EmptyState, ErrorNotice, Loading, Pagination, pageNumber } from '../components/shared.jsx';
import { ReleaseCard } from '../components/ReleaseCard.jsx';
import { api } from '../lib/api.js';
import { messageFor } from '../lib/http.js';

function TopPickAction({ bookId, onSaved }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  async function handleAdd() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api('/user-books', {
        method: 'POST',
        auth: 'required',
        body: { bookId, status: 'want_to_read' },
      });
      onSaved();
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  return (
    <div className="top-pick-action-wrap">
      <button
        type="button"
        className="button secondary compact top-pick-action"
        disabled={busy}
        onClick={handleAdd}
      >
        {busy ? 'Adding…' : '+ Want to Read'}
      </button>
      {error && (
        <span className="top-pick-action-error muted small" role="alert">
          {messageFor(error)}
        </span>
      )}
    </div>
  );
}

export default function Discover() {
  const auth = useAuth();
  const location = useLocation();
  const returnTo = location.pathname + location.search;
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const genre = params.get('genre') ?? '';
  const author = params.get('author') ?? '';
  const page = pageNumber(params.get('page'));
  const catalogRef = useRef(null);
  const searchInputRef = useRef(null);
  const previousPageRef = useRef(page);

  useEffect(() => {
    if (previousPageRef.current !== page) {
      previousPageRef.current = page;
      const prefersReducedMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      catalogRef.current?.scrollIntoView?.({
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
        block: 'start',
      });
    }
  }, [page]);
  const genresResource = useResource('/genres', 'none');
  const fetchedGenres = genresResource.data?.data ?? [];
  const hasExplicitSort = params.has('sort') || params.has('order');
  const sort = params.get('sort') === 'publicationYear' ? 'publicationYear' : hasExplicitSort ? 'rating' : 'publicationYear';
  const order = params.get('order') === 'asc' ? 'asc' : 'desc';
  const genreName = fetchedGenres.find(g => g.slug === genre)?.name ?? genre;
  const [search, setSearch] = useState(q);
  useEffect(() => setSearch(q), [q]);
  const query = new URLSearchParams({ page, limit: 18, sort, order });
  if (q) query.set('q', q);
  if (genre) query.set('genre', genre);
  if (author) query.set('author', author);
  const resource = useResource(`/books?${query}`, 'optional', 'discover');

  const showCurated = Boolean(page === 1 && !q && !genre && !author);
  const showTopPicks = Boolean(auth.user && showCurated);
  const topPicksResource = useResource(showTopPicks ? '/recommendations/top-picks?limit=6' : null, 'required');
  const releasesResource = useResource(showCurated ? '/releases?limit=24' : null, 'none', 'releases-home');

  const [expandedNew, setExpandedNew] = useState(false);
  const [expandedUpcoming, setExpandedUpcoming] = useState(false);

  const allNewReleases = releasesResource.data?.newReleases ?? [];
  const allUpcoming = releasesResource.data?.upcoming ?? [];

  const visibleNewReleases = expandedNew ? allNewReleases.slice(0, 24) : allNewReleases.slice(0, 8);
  const visibleUpcoming = expandedUpcoming ? allUpcoming.slice(0, 24) : allUpcoming.slice(0, 8);

  function change(values, keepPage = false) {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(values)) value ? next.set(key, value) : next.delete(key);
    if (!keepPage) next.delete('page');
    setParams(next);
  }
  const hasFilters = q || genre || author;
  const emptyPage = resource.data?.pagination.total > 0 && !resource.data?.data.length;
  const initialLoading = resource.loading && !resource.data;
  const filterCount = [q, genre, author].filter(Boolean).length;
  const noResultsTitle = filterCount > 1 ? 'No books match these filters' : author ? `No books by “${author}”` : genre ? `No ${genreName} books found` : `No books found for “${q}”`;
  return <div className="container discover-page">
    <section className="discover-hero"><div><p className="eyebrow"><span /> Living Between Pages</p><h1>There’s a world<br />in your <em>next read.</em></h1><p className="hero-copy">Follow your curiosity. Find a story to get lost in,<br className="desktop-break" /> and keep the books you love close.</p></div>
      <div className="hero-aside" aria-hidden="true"><span className="chapter-number">01 /</span><Icon size={56} /><span className="hero-aside-note">One more<br /><em>chapter.</em></span><div className="hero-line" /></div>
    </section>
    <section aria-label="Find books" className="discovery-controls">
      <form className="search-box" onSubmit={event => { event.preventDefault(); searchInputRef.current?.blur(); change({ q: search.trim() }); }} role="search"><Icon name="search" size={22} /><label className="sr-only" htmlFor="book-search">Search by title or author</label><input ref={searchInputRef} id="book-search" type="search" enterKeyHint="search" value={search} maxLength={200} onChange={event => setSearch(event.target.value)} placeholder="Search by title or author" /><button type="submit" className="button compact">Search</button></form>
      <div className="sort-box"><label htmlFor="book-sort">Sort by</label><select id="book-sort" value={`${sort}:${order}`} onChange={event => { const [sort, order] = event.target.value.split(':'); change({ sort, order }); }}><option value="rating:desc">Highest rated</option><option value="rating:asc">Lowest rated</option><option value="publicationYear:desc">Newest published</option><option value="publicationYear:asc">Oldest published</option></select></div>
    </section>
    <nav className="genre-filters" aria-label="Browse by genre"><span className="genre-filter-label">Browse genres</span>{[{ slug: '', name: 'All' }, ...fetchedGenres].map(({ slug, name }) => <button type="button" className={`genre-filter${genre === slug ? ' active' : ''}`} aria-pressed={genre === slug} key={slug || 'all'} onClick={() => change({ genre: slug })}>{name}</button>)}{genresResource.error && <span className="muted small" style={{ marginLeft: '8px', display: 'inline-flex', alignItems: 'center', gap: '6px' }}>Couldn’t load genres. <button type="button" className="text-button" onClick={genresResource.reload}>Retry</button></span>}</nav>
    {showTopPicks && (
      <section aria-label="Top Picks for You" className="top-picks-section">
        {topPicksResource.data?.meta?.personalized && (
          <div className="section-heading">
            <div>
              <p className="eyebrow">Personalized for you</p>
              <h2 id="top-picks-heading">Top Picks for You</h2>
              <p className="section-subheading muted" style={{ fontSize: '14px', marginTop: '4px' }}>Picked from the books you’ve loved.</p>
            </div>
          </div>
        )}
        {topPicksResource.error && <ErrorNotice error={topPicksResource.error} retry={topPicksResource.reload} />}
        {topPicksResource.loading && !topPicksResource.data ? (
          <Loading cards />
        ) : topPicksResource.data?.meta?.personalized === false ? (
          <EmptyState
            title="Top Picks for You"
            action={<Link to="/my-books" className="button secondary">My Books</Link>}
          >
            Rate at least 3 books you&apos;ve read and we&apos;ll start learning your taste.
          </EmptyState>
        ) : topPicksResource.data?.data?.length > 0 ? (
          <div className="book-grid">
            {topPicksResource.data.data.map(book => (
              <article className="book-card" key={book.id}>
                <Link to={`/books/${book.id}`} className="cover-link" aria-label={`Read about ${book.title}`}>
                  <Cover book={book} />
                  <span className="cover-open"><Icon name="arrow" /></span>
                </Link>
                <div className="book-card-meta">
                  <Rating value={book.averageRating} />
                  <h3><Link to={`/books/${book.id}`}>{book.title}</Link></h3>
                  <p>
                    <button type="button" className="author-filter" onClick={() => change({ author: book.author })}>
                      {book.author}
                    </button>
                  </p>
                  <Genres genres={book.genres} onSelect={slug => change({ genre: slug })} />
                  <CoverCredit book={book} />
                  {book.reason && (
                    <p className="pick-reason">
                      {book.reason.type === 'author'
                        ? `Because you've enjoyed books by ${book.reason.label}`
                        : `Because you often rate ${book.reason.label} highly`}
                    </p>
                  )}
                  <TopPickAction bookId={book.id} onSaved={topPicksResource.reload} />
                </div>
              </article>
            ))}
          </div>
        ) : !topPicksResource.error && topPicksResource.data?.meta?.personalized ? (
          <EmptyState title="Top Picks for You">
            We need a little more variety in the catalog to make a good pick for you.
          </EmptyState>
        ) : null}
      </section>
    )}
    {showCurated && (
      <>
        {releasesResource.error && <ErrorNotice error={releasesResource.error} retry={releasesResource.reload} />}
        {releasesResource.loading && !releasesResource.data ? (
          <Loading cards />
        ) : releasesResource.data ? (
          <>
            <section aria-labelledby="new-releases-heading" className="catalog-section">
              <div className="section-heading">
                <div>
                  <p className="eyebrow">Just arrived</p>
                  <h2 id="new-releases-heading">New Releases</h2>
                </div>
              </div>
              {allNewReleases.length > 0 ? (
                <>
                  <div id="new-releases-grid" className="book-grid">
                    {visibleNewReleases.map(book => (
                      <ReleaseCard
                        key={book.id}
                        book={book}
                        type="new"
                        onSelectAuthor={author => change({ author })}
                        onSelectGenre={slug => change({ genre: slug })}
                      />
                    ))}
                  </div>
                  {allNewReleases.length > 8 && (
                    <div className="section-actions">
                      <button
                        type="button"
                        className="text-button"
                        aria-expanded={expandedNew}
                        aria-controls="new-releases-grid"
                        onClick={() => setExpandedNew(prev => !prev)}
                      >
                        {expandedNew ? 'Show less' : 'Show more'}
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <EmptyState title="No recent releases yet.">
                  Check back soon for freshly published books added to the catalog.
                </EmptyState>
              )}
            </section>

            <section aria-labelledby="upcoming-releases-heading" className="catalog-section">
              <div className="section-heading">
                <div>
                  <p className="eyebrow">On the horizon</p>
                  <h2 id="upcoming-releases-heading">Upcoming</h2>
                </div>
              </div>
              {allUpcoming.length > 0 ? (
                <>
                  <div id="upcoming-releases-grid" className="book-grid">
                    {visibleUpcoming.map(book => (
                      <ReleaseCard
                        key={book.id}
                        book={book}
                        type="upcoming"
                        onSelectAuthor={author => change({ author })}
                        onSelectGenre={slug => change({ genre: slug })}
                      />
                    ))}
                  </div>
                  {allUpcoming.length > 8 && (
                    <div className="section-actions">
                      <button
                        type="button"
                        className="text-button"
                        aria-expanded={expandedUpcoming}
                        aria-controls="upcoming-releases-grid"
                        onClick={() => setExpandedUpcoming(prev => !prev)}
                      >
                        {expandedUpcoming ? 'Show less' : 'Show more'}
                      </button>
                    </div>
                  )}
                </>
              ) : (
                <EmptyState title="No upcoming releases yet.">
                  Check back soon for upcoming titles arriving in the coming months.
                </EmptyState>
              )}
            </section>
          </>
        ) : null}
      </>
    )}
    <section ref={catalogRef} aria-labelledby="discover-heading" className="catalog-section"><div className="section-heading"><div><p className="eyebrow">The bookshelf</p><h2 id="discover-heading">{author ? `Books by “${author}”` : q ? `Results for “${q}”` : 'Discover something good'}</h2></div>{resource.data && <span className="muted small" role="status" aria-live="polite">{resource.loading ? 'Updating results…' : resource.error ? 'Showing previous results.' : `${resource.data.pagination.total} ${resource.data.pagination.total === 1 ? 'book' : 'books'}`}</span>}</div>
      {q || genre || author ? <div className="filter-line">{q && <div className="filter-item"><span>Search</span><button type="button" className="active-filter" aria-label={`Clear search filter: ${q}`} onClick={() => { setSearch(''); change({ q: null }); }}><span className="active-filter-label">{q}</span><Icon name="close" size={14} /></button></div>}{genre && <div className="filter-item"><span>Genre</span><button type="button" className="active-filter" aria-label={`Clear genre filter: ${genreName}`} onClick={() => change({ genre: null })}><span className="active-filter-label">{genreName}</span><Icon name="close" size={14} /></button></div>}{author && <div className="filter-item"><span>Author</span><button type="button" className="active-filter" aria-label={`Clear author filter: ${author}`} onClick={() => change({ author: null })}><span className="active-filter-label">{author}</span><Icon name="close" size={14} /></button></div>}</div> : <p className="genre-hint">See something you like? Choose a genre label on a book to explore more.</p>}
      {resource.error && <ErrorNotice error={resource.error} retry={resource.reload} />}
      {initialLoading ? <Loading cards /> : resource.data?.data.length ? <>
        <div className="book-grid">{resource.data.data.map(book => <article className="book-card" key={book.id}><Link to={`/books/${book.id}`} state={{ returnTo }} className="cover-link" aria-label={`Read about ${book.title}`}><Cover book={book} /><span className="cover-open"><Icon name="arrow" /></span></Link><div className="book-card-meta"><Rating value={book.averageRating} /><h3><Link to={`/books/${book.id}`} state={{ returnTo }}>{book.title}</Link></h3><p><button type="button" className="author-filter" onClick={() => change({ author: book.author })}>{book.author}</button></p><Genres genres={book.genres} onSelect={slug => change({ genre: slug })} /><CoverCredit book={book} /></div></article>)}</div>
      </> : !resource.error && <EmptyState title={emptyPage ? 'No books on this page' : hasFilters ? noResultsTitle : 'The first chapter is still to come'} action={emptyPage ? <button className="button secondary" onClick={() => change({ page: 1 }, true)}>Back to first page</button> : hasFilters && <div className="my-books-empty-actions"><button className="button secondary" onClick={() => { setSearch(''); setParams({}); }}>Clear filters</button>{q && !genre && !author && !resource.loading && resource.data?.pagination.total === 0 && <Link className="button" to={'/book-requests?' + new URLSearchParams({ title: q })}>Request this book</Link>}</div>}>{emptyPage ? 'Return to the first page to explore the books in these results.' : hasFilters ? 'Try a different title, author, or genre. A good read may be just one search away.' : 'There aren’t any books in the catalog yet. When books are added, you’ll find them here.'}</EmptyState>}
      {!resource.loading && <Pagination pagination={resource.data?.pagination} onPage={page => change({ page }, true)} />}
    </section>
    <div className="reading-note"><Icon size={23} /><p>Every bookshelf starts with a little curiosity.</p><span>Make room for your next favorite.</span></div>
  </div>;
}
