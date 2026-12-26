import { copyrightEmail, feedbackUrl } from '../lib/bookCovers.js';

export default function Copyright() {
  const reportUrl = copyrightEmail ? `mailto:${copyrightEmail}?subject=Bookish%20copyright%20report` : feedbackUrl;
  return <section className="container page-space copyright-page">
    <h1>Copyright and cover reports</h1>
    <p>Bookish displays covers to help readers identify editions, discover books and discuss what they read. Rights in cover artwork remain with their respective holders.</p>
    <p>Only share material on Bookish if you have the right to share it.</p>
    <h2>Report a cover</h2>
    <p>Include the Bookish page URL, the title or ISBN, the reason for the report and your contact details. If you represent a rights holder, explain your authority to act on their behalf. We remove a cover when its rights holder asks us to.</p>
    <p><a href={reportUrl}>Send a copyright report</a></p>
  </section>;
}
