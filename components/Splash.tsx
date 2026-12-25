import Logo from "./Logo";

// The logo's entrance when the app is opened: "Belter" lands, the tile pops, and
// it's gone in under a second and a half. Drawn by the server and moved by CSS
// alone (app/styles/splash.css), so it plays while the app loads behind it rather
// than holding anything up, and a script that fails can't leave it on screen.
//
// Once per launch, not per page or reload. Never when a notification was tapped:
// that person wants the job.
const SKIP = `try{var s=sessionStorage;if(s.splash||/[?&]incident=/.test(location.search))document.documentElement.classList.add("no-splash");s.splash=1}catch(e){document.documentElement.classList.add("no-splash")}`;

export default function Splash() {
  return (
    <>
      <script dangerouslySetInnerHTML={{ __html: SKIP }} />
      <div className="splash" aria-hidden="true"><Logo label={null} /></div>
    </>
  );
}
