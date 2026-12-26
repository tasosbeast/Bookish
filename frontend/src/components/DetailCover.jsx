import { useState } from 'react';
import { Cover, CoverCredit } from './shared.jsx';
import { googleBooksCover } from '../lib/bookCovers.js';

export default function DetailCover({ book }) {
  const [failed, setFailed] = useState(false);
  const source = googleBooksCover(book);
  return <div className="detail-cover-wrap">
    {source && !failed ? <>
      <a className="book-cover detail-cover" href={source.edition} aria-label={`View ${book.title} on Google Books`}>
        <img src={source.image} alt={`Cover of ${book.title}`} onError={() => setFailed(true)} />
      </a>
      <a className="cover-caption" href={source.edition}>View on Google Books</a>
      <img className="cover-source-credit" src="https://books.google.com/googlebooks/images/poweredby.png" alt="Powered by Google" />
    </> : <>
      <Cover book={book} className="detail-cover" />
      <CoverCredit book={book} />
      {source && <a className="cover-caption" href={source.edition}>View on Google Books</a>}
    </>}
  </div>;
}
