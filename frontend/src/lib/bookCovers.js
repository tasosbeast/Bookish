const googleBooksEditions = new Map([
  ['9781538775790', '6OMH0QEACAAJ'],
]);

// Same artwork as the catalogued edition, taken from another Open Library edition of the work.
const openLibraryCoverIds = new Map([
  ['9781538775790', 15161081],
]);

export const feedbackUrl = 'https://docs.google.com/forms/d/e/1FAIpQLScCd1pH7Spq2p0i5aZo0eIq3NmHzBKfIgaaITJLioO-s2QoEA/viewform?usp=sharing&ouid=106005455597214982303';
export const copyrightEmail = import.meta.env?.VITE_COPYRIGHT_EMAIL?.trim();
const hiddenBookIds = new Set((import.meta.env?.VITE_HIDDEN_COVER_BOOK_IDS ?? '')
  .split(',').map(id => id.trim()).filter(Boolean));

export function isCoverHidden(book) {
  return book.id != null && hiddenBookIds.has(String(book.id));
}

export function openLibraryFallbackCover(book) {
  if (book.coverImageUrl || isCoverHidden(book)) return null;
  const id = openLibraryCoverIds.get(book.isbn?.replace(/[ -]/g, ''));
  return id ? `https://covers.openlibrary.org/b/id/${id}-L.jpg?default=false` : null;
}

// Google requires its logo and a link to its page of the book wherever we show one of its covers.
export function googleBooksEdition(book) {
  if (isCoverHidden(book)) return null;
  const volume = /^https:\/\/books\.google\.com\/books\/content\?(?:.*&)?id=([\w-]+)/.exec(book.coverImageUrl ?? '')?.[1];
  return volume ? `https://books.google.com/books?id=${volume}` : null;
}

export function googleBooksCover(book) {
  if (!copyrightEmail || isCoverHidden(book) || book.coverImageUrl || openLibraryFallbackCover(book)) return null;
  const volume = googleBooksEditions.get(book.isbn?.replace(/[ -]/g, ''));
  if (!volume) return null;
  return {
    image: `https://books.google.com/books/content?id=${volume}&printsec=frontcover&img=1&zoom=5`,
    edition: `https://books.google.com/books?id=${volume}`,
  };
}
