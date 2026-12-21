export function safeNext(requested) {
  return /^\/(my-books|books\/[^/?#]+|book-requests|admin\/book-requests)(\?|$)/.test(requested ?? '')
    ? requested : '/my-books';
}
