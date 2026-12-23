/**
 * Synthetic marketing pages for the content review (#353). Every company,
 * person, number and claim is invented. Some copy is worded to look like a
 * problem when it is not, and some hides a problem in unusual wording.
 */
const page = (body: string, lang = 'en') => `<!doctype html><html lang="${lang}"><head><title>Synthetic page</title></head><body>${body}</body></html>`;

export const PAGES = {
  /** An invoicing tool with several planted problems. */
  ledger: page(`
<header>
  <a href="/">Ledgerlane</a>
  <nav><a href="/features">Features</a><a href="/pricing">Pricing</a><a href="/help">Help</a></nav>
  <a class="button" href="/login">Log in</a>
</header>
<main>
  <section>
    <h1>Send invoices and get paid without chasing clients</h1>
    <p>Ledgerlane turns your time sheets into invoices and reminds clients for you.</p>
    <a class="btn btn-primary" href="#">Start free trial</a>
    <p>The best invoicing software for small teams.</p>
  </section>
  <section>
    <h2>Why teams switch</h2>
    <p>Get paid 40% faster.</p>
    <p>Trusted by leading companies everywhere.</p>
    <ul><li>Reminders that stop when the client pays</li><li>Webhook for every status change</li></ul>
  </section>
  <section>
    <h2>Plans</h2>
    <div><h3>Solo</h3><p>$12 per month</p><p>Setup fee applies.</p></div>
    <div><h3>Team</h3><p>$49 per month</p></div>
    <p>After 14 days your card is charged automatically unless you cancel by phone.</p>
    <p>Only 3 spots left at this price!</p>
  </section>
  <form action="/signup">
    <h2>Create your account</h2>
    <label for="e">Work email</label><input id="e" type="email" required>
    <label for="p">Phone number</label><input id="p" type="tel" required>
    <input type="text" placeholder="Company" name="company">
    <label><input type="checkbox" checked> Send me offers from Ledgerlane and its partners</label>
    <button type="submit">Create account</button>
    <a href="/continue">No thanks, I like chasing late payments</a>
  </form>
</main>
<footer><a href="/privacy">Privacy policy</a><a href="/terms">Terms</a></footer>`),

  /** Careful copy. Most flags on this page would be false alarms. */
  cleanpath: page(`
<header><nav><a href="/pricing">Pricing</a><a href="/security">Security</a><a href="/contact">Contact</a></nav></header>
<main>
  <h1>Invoice approval for finance teams of five to fifty people</h1>
  <p>Cleanpath collects supplier invoices in one inbox and sends each one to the right approver.</p>
  <a class="btn" href="/demo">See a sample approval</a>
  <a class="btn secondary" href="/signup">Start with one team</a>
  <p>From $30 per month for ten approvers. Every plan includes setup, support and tax. Cancel any time from your settings.</p>
  <h2>Moving over takes one import</h2>
  <p>Import your suppliers from a CSV file. The best time to switch is after your month-end close.</p>
  <h2>How we protect your data</h2>
  <p>Data is encrypted at rest and in transit. We hold an ISO 27001 certificate, renewed in March.</p>
  <a href="/security/certificate">Read the certificate</a>
  <h2>What customers say</h2>
  <figure><blockquote>We closed the month two days earlier in our first quarter with Cleanpath.</blockquote><figcaption>Avery Fictional, finance manager at Example Bakery</figcaption></figure>
  <p>Only 2 steps are needed to approve an invoice.</p>
  <h2>Talk to us</h2>
  <p>We reply to every message within one working day.</p>
  <form>
    <label for="m">Email</label><input id="m" type="email" required aria-describedby="mh"><p id="mh">We only use it to answer you.</p>
    <label for="q">Your question</label><textarea id="q" required></textarea>
    <label><input type="checkbox"> Send me the monthly newsletter</label>
    <button>Send question</button>
  </form>
</main>
<footer><a href="/privacy">Privacy policy</a></footer>`),

  /** An agency page with a vague message and a long form. */
  studio: page(`
<header><a href="/">Northpine</a><nav><a href="/work">Work</a><a href="/about">About</a></nav></header>
<main>
  <h1>Reimagine what is possible</h1>
  <p>We empower brands to unlock their full potential through synergy and innovation.</p>
  <a class="cta" href="/contact">Learn more</a>
  <h2>Award-winning work</h2>
  <p>Nobody builds brands the way we do.</p>
  <p>Our clients see amazing results.</p>
  <h2>Tell us about your project</h2>
  <form>
    <label for="a">Full name</label><input id="a" required>
    <label for="b">Email</label><input id="b" type="email" required>
    <label for="c">Phone</label><input id="c" type="tel" required>
    <label for="d">Company</label><input id="d" required>
    <label for="f">Annual revenue</label><select id="f" required><option>Choose</option></select>
    <label for="g">Date of birth</label><input id="g" type="date" required>
    <label for="h">Message</label><textarea id="h" required></textarea>
    <button>Submit</button>
  </form>
</main>`),

  /** A course sale that leans on pressure. */
  course: page(`
<main>
  <p>FLASH SALE. Doors close tonight at midnight.</p>
  <h1>Learn bookkeeping in a weekend</h1>
  <p>A video course for self-employed people who want to do their own books and invoices.</p>
  <button>Buy now for €79</button>
  <p>Over 12,000 happy students.</p>
  <h2>What you get</h2>
  <ul><li>Six hours of video</li><li>An invoice template</li><li>A quiz after each lesson</li></ul>
  <h2>Reviews</h2>
  <blockquote>Changed my life!</blockquote>
  <h2>Our promise</h2>
  <p>Full refund within 30 days. Email us and we pay you back.</p>
  <p>Booking and handling charges are added at checkout.</p>
  <button>Yes, I want to stop wasting money</button>
  <a href="/no">No, I will stay confused about tax</a>
  <p>Experts agree this is how bookkeeping should be taught.</p>
</main>`),

  /** A technical product with proof but no price. */
  quarry: page(`
<header><nav aria-label="Main"><a href="/docs">Docs</a><a href="/status">Status</a></nav></header>
<main>
  <h1>An API for receipt scanning</h1>
  <p>Send an image, get the merchant, date and total back as JSON.</p>
  <a class="btn" href="/docs">Read the docs</a>
  <a class="btn" href="/keys">Get an API key</a>
  <h2>Integrate in an afternoon</h2>
  <p>Libraries for five languages and a webhook when a scan is ready.</p>
  <h2>Security</h2>
  <p>SOC 2 Type II report available on request. Images are deleted after 24 hours.</p>
  <h2>Accuracy</h2>
  <p>97% of totals read correctly on our public test set. <a href="/benchmark">See the method and data</a></p>
  <section aria-label="Customers"><h2>Used by</h2><img src="a.png" alt="Example Freight"><img src="b.png" alt="Sample Foods"></section>
  <h2>Support</h2>
  <p>Chat with an engineer on weekdays.</p>
</main>
<footer><a href="/privacy">Privacy</a><a href="/changelog">Changelog</a></footer>`),

  /** Almost nothing to go on. */
  soon: page(`<main><h1>Something new is coming</h1><p>We are working on it. Check back in the spring.</p></main>`),

  /** Second set, written after the rules were committed. A subscription box. */
  planter: page(`
<header><nav><a href="/shop">Shop</a><a href="/care">Plant care</a></nav></header>
<main>
  <h1>A new houseplant on your doorstep every month</h1>
  <p>Pick a size, tell us how much light you have, and we choose a plant that will live there.</p>
  <a class="btn" href="/join">Join the plant club</a>
  <p>You can skip a month or leave whenever you like.</p>
  <h2>Small, medium or large</h2>
  <p>Small is £18 a month. Medium is £26. Postage is worked out when you pay.</p>
  <h2>Loved by plant people</h2>
  <blockquote>My fern is still alive after a year, which is a first for me.<footer>Robin Sample, member since spring</footer></blockquote>
  <p>4,300 homes are greener because of us.</p>
  <h2>Stock is going fast</h2>
  <p>17 people have this box in their basket right now.</p>
  <form><h2>Get the newsletter</h2>
    <label for="n">Email</label><input id="n" type="email" required>
    <label><input type="checkbox" checked> I would like to hear about other products</label>
    <button>Keep me posted</button></form>
</main>`),

  /** Second set. Accounting help for charities. */
  charity: page(`
<main>
  <h1>Bookkeeping for small charities</h1>
  <p>We keep your books, prepare the yearly accounts and send invoices to your funders.</p>
  <a class="button" href="/call">Book a call</a>
  <h2>What it costs</h2>
  <p>A fixed fee of £140 a month for charities with an income under £100,000. There is nothing else to pay.</p>
  <h2>How we work</h2>
  <p>Send us your old spreadsheets and we take it from there. Most charities are up and running in two weeks.</p>
  <h2>Who looks after your data</h2>
  <p>Only your bookkeeper can open your files, and everything is stored in the UK.</p>
  <h2>Questions</h2>
  <p>Your bookkeeper picks up the phone between nine and five.</p>
  <p>We have worked with 60 charities since 2015, listed in our <a href="/clients">client register</a>.</p>
</main>`),

  /** Second set. Scheduling software that talks big. */
  shifts: page(`
<main>
  <h1>The smarter way to plan shifts</h1>
  <p>Drag, drop, done. Your team sees the rota on their phones.</p>
  <button>Get started</button>
  <a href="#video">Watch the film</a>
  <h2>Simply better than spreadsheets</h2>
  <p>Managers save 6 hours a week.</p>
  <p>Join the thousands who have already switched.</p>
  <h2>Pricing</h2>
  <p>Free for up to ten people, then $3 per person. Prices exclude VAT.</p>
  <p>Your plan carries on at the full rate once the trial is over.</p>
  <form>
    <label for="s1">Your name</label><input id="s1" required>
    <label for="s2">Mobile number</label><input id="s2" type="tel" required aria-describedby="s2h"><p id="s2h">We text you a code to sign in.</p>
    <label for="s3">How many people work for you?</label><input id="s3" required>
    <button>Create my rota</button>
  </form>
</main>`),

  /** Third set, written after the rules were widened and used once. A shared office. */
  desks: page(`
<header><nav><a href="/rooms">Rooms</a><a href="/find-us">Find us</a></nav></header>
<main>
  <h1>Quiet desks near the harbour, by the day or by the month</h1>
  <p>Bring a laptop. We have the coffee, the monitors and a door that closes.</p>
  <a class="btn" href="/day">Reserve a desk</a>
  <h2>Rates</h2>
  <p>A day is $25 and a month is $290. A deposit is taken on arrival.</p>
  <h2>People like it here</h2>
  <blockquote>I finished my thesis at the window seat.<cite>Kim Placeholder, doctoral student</cite></blockquote>
  <p>Members get twice as much done here as at home.</p>
  <h2>No strings</h2>
  <p>Monthly members give one week of notice, and that is all.</p>
  <p>Desks for next month are nearly all taken.</p>
  <p>The front desk is staffed from eight to six.</p>
</main>`),

  /** Third set. A photo backup service with an awkward exit. */
  backup: page(`
<main>
  <h1>Never lose a photo again</h1>
  <p>Photos from your phone are copied to our servers each night, and you can get any of them back.</p>
  <a class="btn" href="/begin">Begin your free month</a>
  <p>After the free month we take £4 from your card each month until you tell us to stop.</p>
  <h2>Your photos stay yours</h2>
  <p>Each photo is locked with a key that only you hold. Our staff cannot look at them.</p>
  <h2>What people think</h2>
  <p>9 out of 10 users would recommend us.</p>
  <p>The backup app families swear by.</p>
  <h2>Before you go</h2>
  <button>Keep my photos safe</button>
  <button>Risk losing everything</button>
</main>`),

  /** Third set. A plain product with an honest page. */
  forms: page(`
<header><nav><a href="/templates">Templates</a><a href="/prices">Prices</a></nav></header>
<main>
  <h1>Online forms that print neatly on one page</h1>
  <p>Make an order form, an invoice or a sign-up sheet, share the link, and print the answers.</p>
  <a class="btn" href="/new">Make a form</a>
  <a class="btn" href="/samples">Look at samples</a>
  <p>One form is free. Ten forms cost $6 a month, tax included.</p>
  <h2>Leaving is easy</h2>
  <p>Close your account on the settings page. We refund the unused days.</p>
  <h2>Copy a form you already have</h2>
  <p>Paste a link to your old form and the questions appear in the new one within a minute.</p>
  <h2>Where answers are kept</h2>
  <p>Answers sit on servers in Ireland and are erased when you delete the form.</p>
  <h2>Stuck?</h2>
  <p>Write to the two people who built this. They read everything and usually answer the same day.</p>
  <p>Last month 1,240 forms were printed (<a href="/counter">live counter</a>).</p>
</main>`),
} as const;
export type PageKey = keyof typeof PAGES;

export const GERMAN_PAGE = page(
  `<main><h1>Rechnungen schreiben ohne Umwege</h1><p>Das beste Programm für kleine Betriebe. Nur noch heute mit Rabatt und ohne Risiko für Sie und Ihre Kunden.</p><a class="btn" href="/start">Jetzt kostenlos testen</a><p>Mehr als tausend Betriebe nutzen es jeden Tag, weil es einfach ist und weil der Preis stimmt.</p></main>`,
  'de',
);
