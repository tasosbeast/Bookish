import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth.js';
import { useResource } from '../hooks/useResource.js';
import { api } from '../lib/api.js';
import { ShelfForm, ReviewForm } from '../components/ReadingForms.jsx';
import DetailCover from '../components/DetailCover.jsx';
import { Rating, Genres, Icon, ErrorNotice, Loading, Pagination, pageNumber } from '../components/shared.jsx';

function Review({ review, canLike, onSaved, next }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  async function saveLike() {
    setBusy(true); setError(null);
    try { await api(`/reviews/${review.id}/like`, { method: review.likedByMe ? 'DELETE' : 'PUT', auth: 'required' }); onSaved(); }
    catch (error) { setError(error); } finally { setBusy(false); }
  }
  return <article className="review-card" id={`review-${review.id}`}><div className="review-heading"><div className="review-author"><span className="avatar">{review.user.username[0].toUpperCase()}</span><div><strong>{review.user.username}</strong><time dateTime={review.createdAt}>{new Date(review.createdAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</time></div></div><Rating value={review.rating} /></div>{review.reviewText ? <p className="review-text">{review.reviewText}</p> : <p className="muted small italic">This reader left a rating.</p>}<ErrorNotice error={error} />{canLike ? <button className={`like-button ${review.likedByMe ? 'is-liked' : ''}`} aria-pressed={review.likedByMe} disabled={busy} onClick={saveLike}><Icon name="heart" size={17} />{busy ? 'Saving…' : review.likedByMe ? 'Liked' : 'Like'}<span>{review.likesCount}</span></button> : <Link className="like-button" to={`/login?next=${encodeURIComponent(next)}`}><Icon name="heart" size={17} />Log in to like<span>{review.likesCount}</span></Link>}</article>;
}

const DESCRIPTION_LIMIT = 600;
const DESCRIPTION_PREVIEW = 450;

// Long descriptions start shortened, so the shelf controls stay within reach on a phone.
function Description({ text }) {
  const [expanded, setExpanded] = useState(false);
  if (!text) return <p className="book-description">There isn’t a description for this book yet.</p>;
  if (text.length <= DESCRIPTION_LIMIT) return <p className="book-description">{text}</p>;
  const preview = `${text.slice(0, DESCRIPTION_PREVIEW).replace(/\s+\S*$/, '').replace(/\s*\n.{0,60}$/, '')}…`;
  return <><p className="book-description" id="book-description">{expanded ? text : preview}</p><button type="button" className="text-button description-toggle" aria-expanded={expanded} aria-controls="book-description" onClick={() => setExpanded(!expanded)}>{expanded ? 'Show less' : 'Read more'}</button></>;
}

export default function BookDetails() {
  const { id } = useParams();
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const returnTo = location.state?.returnTo;
  const backToDiscover = typeof returnTo === 'string' && (returnTo === '/' || returnTo.startsWith('/?')) ? returnTo : '/';
  const auth = useAuth();
  const [notice, setNotice] = useState('');
  const [removed, setRemoved] = useState({});
  const [reconcilingDeletion, setReconcilingDeletion] = useState(false);
  useEffect(() => { setNotice(''); setRemoved({}); setReconcilingDeletion(false); }, [id, auth.user?.id]);
  const focusReviewId = params.get('reviewId');
  const bookQuery = `/books/${id}?page=${pageNumber(params.get('page'))}&limit=10${focusReviewId ? `&reviewId=${encodeURIComponent(focusReviewId)}` : ''}`;
  const book = useResource(bookQuery, 'optional', id);
  const personal = useResource(auth.user ? `/user-books/${id}` : null, 'required', id);
  const path = `/books/${id}`;
  useEffect(() => {
    if (!reconcilingDeletion || book.loading || personal.loading || book.error || personal.error) return;
    setRemoved({}); setReconcilingDeletion(false);
  }, [reconcilingDeletion, book.loading, book.error, personal.loading, personal.error]);
  function saved(message, options) {
    if (options?.shelf || options?.reviewId) {
      setRemoved(current => ({ ...current, ...(options.shelf ? { shelf: true } : {}), ...(options.reviewId ? { reviewId: options.reviewId } : {}) }));
      setReconcilingDeletion(true);
    }
    if (options?.scrollToReview) {
      document.getElementById('review')?.scrollIntoView({ behavior: 'smooth' });
    }
    if (message) { setNotice(message); } else { setNotice(''); }
    book.reload(); personal.reload();
  }
  
  useEffect(() => {
    if (!book.loading && !personal.loading && location.hash) {
      const targetId = decodeURIComponent(location.hash.slice(1));
      if (targetId === 'review' || targetId.startsWith('review-')) {
        const element = document.getElementById(targetId);
        if (element) {
          element.scrollIntoView({ behavior: 'smooth' });
          const nextParams = new URLSearchParams(params);
          nextParams.delete('reviewId');
          const effectivePage = book.data?.data?.reviews?.pagination?.page;
          if (effectivePage && effectivePage > 1) {
            nextParams.set('page', effectivePage.toString());
          } else {
            nextParams.delete('page');
          }
          const searchStr = nextParams.toString();
          const nextSearch = searchStr ? `?${searchStr}` : '';
          navigate(`/books/${id}${nextSearch}`, { replace: true, state: {} });
        }
      }
    }
  }, [location.hash, location.key, location.state, book.loading, personal.loading, auth.user, id, params, navigate, book.data]);

  if (book.loading && !book.data) return <div className="container page-space"><Loading /></div>;
  if (book.error && !book.data) return <div className="container page-space"><Link className="back-link" to={backToDiscover}>← Back to discover</Link><ErrorNotice error={book.error} retry={book.reload} /></div>;
  const data = book.data.data;
  const personalData = personal.data && {
    ...personal.data.data,
    ...(removed.shelf && {
      shelf: personal.data.data.shelf ? { ...personal.data.data.shelf, status: null } : null,
    }),
    ...(removed.reviewId && { review: null }),
  };
  const reviews = removed.reviewId ? { ...data.reviews, data: data.reviews.data.filter(review => review.id !== removed.reviewId) } : data.reviews;
  const bookStatus = book.loading ? 'Updating book and reviews…' : book.error ? 'Showing previously loaded book and reviews.' : null;
  const personalStatus = personal.loading ? 'Updating your reading data…' : personal.error && personalData ? 'Showing previously loaded reading data.' : null;

  return <div className="container details-page"><Link className="back-link" to={backToDiscover}>← Back to discover</Link><ErrorNotice error={book.error} retry={book.reload} />{bookStatus && <p className="muted small" role="status" aria-live="polite">{bookStatus}</p>}<section className="book-detail-grid"><DetailCover key={data.id ?? data.isbn} book={data} /><div className="detail-copy"><p className="eyebrow">Between the covers</p><h1>{data.title}</h1><p className="detail-author">by <Link className="author-filter" to={`/?author=${encodeURIComponent(data.author)}`}>{data.author}</Link></p><Rating value={data.averageRating} count={data.ratingsCount} /><Genres genres={data.genres} /><Description key={data.id} text={data.description} /><dl className="book-facts">{data.publicationYear && <div><dt>Published</dt><dd>{data.publicationYear}</dd></div>}{data.isbn && <div><dt>ISBN</dt><dd>{data.isbn}</dd></div>}</dl>
      {notice && <p className="success-notice" role="status"><Icon name="check" size={18} />{notice}</p>}
      {auth.user ? <><ErrorNotice error={personal.error} retry={personal.reload} />{personalStatus && <p className="muted small" role="status" aria-live="polite">{personalStatus}</p>}{personalData ? <ShelfForm key={`${id}-${auth.user.id}`} personal={personalData} onSaved={saved} onSaveStart={() => setNotice('')} /> : personal.loading ? <Loading /> : null}</> : <div className="join-note"><h2>Make it part of your story.</h2><p>Keep track of your reading and share your thoughts.</p><Link className="button" to={`/login?next=${encodeURIComponent(path)}`}>Log in to add this book <Icon name="arrow" size={17} /></Link></div>}
    </div></section>
    <section className="reviews-layout" aria-labelledby="reviews-heading" aria-busy={book.loading}><div><div className="section-heading"><div><p className="eyebrow">From one reader to another</p><h2 id="reviews-heading">Reader reviews</h2></div><span className="muted small">{reviews.pagination.total} total</span></div>{reviews.data.length ? reviews.data.map(review => <Review key={review.id} review={review} canLike={Boolean(auth.user)} onSaved={book.reload} next={path} />) : <div className="quiet-empty">{reviews.pagination.total ? 'No reviews on this page. Choose an earlier page to keep reading.' : 'No reviews yet. Your perspective could be the first.'}</div>}<Pagination pagination={reviews.pagination} onPage={page => setParams({ page })} /></div><aside className="review-editor" id="review">{auth.user && personalData ? <ReviewForm key={`${id}-${auth.user.id}`} personal={personalData} onSaved={saved} /> : auth.user && personal.error ? <div className="reader-note"><Icon size={30} /><h3>Your reading data is unavailable</h3><p>Try again to update your shelf or review.</p></div> : <div className="reader-note"><Icon size={30} /><h3>Stories are better shared.</h3><p>Every reading experience is a little different. Yours belongs here, too.</p></div>}</aside></section>
  </div>;
}
