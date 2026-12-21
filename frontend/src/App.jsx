import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from './hooks/useAuth.js';
import { Loading, EmptyState } from './components/shared.jsx';
import Layout from './components/Layout.jsx';
import Discover from './pages/Discover.jsx';
import BookDetails from './pages/BookDetails.jsx';
import MyBooks from './pages/MyBooks.jsx';
import BookRequests from './pages/BookRequests.jsx';
import AdminBookRequests from './pages/AdminBookRequests.jsx';
import Account from './pages/Account.jsx';
import AuthPage from './pages/AuthPage.jsx';
import Friends from './pages/Friends.jsx';
import Feed from './pages/Feed.jsx';
import Challenges from './pages/Challenges.jsx';
import Calendar from './pages/Calendar.jsx';
import Copyright from './pages/Copyright.jsx';

function RequireAuth({ children }) {
  const auth = useAuth();
  const location = useLocation();
  if (auth.status === 'restoring') return <div className="container page-space"><Loading /></div>;
  if (!auth.user) return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  return children;
}

export default function App() {
  return <BrowserRouter><Routes><Route element={<Layout />}><Route index element={<Discover />} /><Route path="feed" element={<RequireAuth><Feed /></RequireAuth>} /><Route path="copyright" element={<Copyright />} /><Route path="books/:id" element={<BookDetails />} /><Route path="my-books" element={<RequireAuth><MyBooks /></RequireAuth>} /><Route path="book-requests" element={<RequireAuth><BookRequests /></RequireAuth>} /><Route path="admin/book-requests" element={<RequireAuth><AdminBookRequests /></RequireAuth>} /><Route path="calendar" element={<RequireAuth><Calendar /></RequireAuth>} /><Route path="challenges" element={<RequireAuth><Challenges /></RequireAuth>} /><Route path="friends" element={<RequireAuth><Friends /></RequireAuth>} /><Route path="account" element={<RequireAuth><Account /></RequireAuth>} /><Route path="login" element={<AuthPage key="login" />} /><Route path="signup" element={<AuthPage key="signup" signup />} /><Route path="*" element={<div className="container"><EmptyState title="This page has turned">Use Discover to find your way back to the books.</EmptyState></div>} /></Route></Routes></BrowserRouter>;
}
