import { listBooks, bookDetails } from '../services/books.js';
import { fillSearchFromOpenLibrary } from '../services/open-library-fill.js';
export async function list(req, res) {
  const { query } = req.validated;
  const result = await listBooks(query);
  const added = await fillSearchFromOpenLibrary(query, result.pagination.total);
  res.json(added ? await listBooks(query) : result);
}
export async function detail(req, res) {
  res.set('Cache-Control', 'no-store');
  res.vary('Authorization');
  res.json(await bookDetails(req.validated.params.id, req.validated.query, req.auth?.userId));
}
