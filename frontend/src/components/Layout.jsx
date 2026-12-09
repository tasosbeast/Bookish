import { useState, useEffect } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../hooks/useAuth.js';
import { session } from '../lib/api.js';
import { Icon, ErrorNotice } from './shared.jsx';
import { NotificationBell } from './NotificationBell.jsx';
import { feedbackUrl } from '../lib/bookCovers.js';

function BrandWordmark({ className }) {
  return <Link to="/" className={className} aria-label="Bookish"><span className="wordmark" aria-hidden="true">b<Icon className="wordmark-book" strokeWidth={2} />kish<span className="brand-dot">.</span></span></Link>;
}

export default function Layout() {
  const auth = useAuth();
  const location = useLocation();
  const [logoutError, setLogoutError] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { window.scrollTo(0, 0); }, [location.pathname]);
  useEffect(() => { if (auth.user) setLogoutError(null); }, [auth.user]);
  async function logout() {
    setBusy(true); setLogoutError(null);
    try {
      await session.logout({
        onUnconfirmed: error => {
          if (session.getSnapshot().status === 'guest') setLogoutError(error);
        },
      });
    } catch (error) { setLogoutError(error); } finally { setBusy(false); }
  }
  return <div className="app-shell">
    <a href="#main" className="skip-link">Skip to content</a>
    <header className="site-header"><div className="header-inner">
      <BrandWordmark className="brand" />
      <nav className="main-nav" aria-label="Main navigation"><NavLink to="/" end>Discover</NavLink>{auth.user && <NavLink to="/feed">Feed</NavLink>}<NavLink to="/my-books">My Books</NavLink>{auth.user && <NavLink to="/calendar">Calendar</NavLink>}{auth.user && <NavLink to="/challenges">Challenges</NavLink>}{auth.user && <NavLink to="/friends">Friends</NavLink>}</nav>
      <div className="account-nav">{auth.status === 'restoring' ? <span className="muted small">Opening your bookshelf…</span> : auth.user ? <>
        <NotificationBell userId={auth.user.id} />
        <Link className="reader-name" to="/account" title="View account"><span className="avatar">{auth.user.username.slice(0, 1).toUpperCase()}</span><span>{auth.user.username}</span></Link>
        <button className="text-button" disabled={busy} onClick={logout}>{busy ? 'Signing out…' : 'Sign out'}</button>
      </> : <><Link className="login-link" to="/login">Log in</Link><Link className="button compact" to="/signup">Join Bookish</Link></>}</div>
    </div></header>
    {(auth.error || logoutError) && <div className="container pt-4"><ErrorNotice error={logoutError || auth.error} retry={auth.error ? () => session.refresh().catch(() => {}) : undefined} /></div>}
    <main id="main" tabIndex={-1}><Outlet /></main>
    <footer className="site-footer container"><BrandWordmark className="footer-brand" /><span>A home for your next chapter.</span><span className="footer-note">Book metadata and covers: <a href="https://openlibrary.org/">Open Library</a></span><span className="footer-note"><a href={feedbackUrl} target="_blank" rel="noopener noreferrer">Send feedback</a></span><Link className="footer-copyright" to="/copyright">Copyright / Report a cover</Link></footer>
  </div>;
}
