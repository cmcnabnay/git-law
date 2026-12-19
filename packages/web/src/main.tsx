import "./local/bufferPolyfill.js";
import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter, Routes, Route, Link, useLocation } from "react-router-dom";
import "./styles.css";
import { RepoListPage } from "./pages/RepoListPage.js";
import { RepoDetailPage } from "./pages/RepoDetailPage.js";
import { PrDetailPage } from "./pages/PrDetailPage.js";
import { BlobPage } from "./pages/BlobPage.js";
import { LocalFilePage } from "./pages/LocalFilePage.js";
import { LoginPage } from "./pages/LoginPage.js";
import { RepoHeaderProvider, useRepoHeaderName } from "./context/repoHeader.js";
import { AuthProvider, useAuth } from "./context/auth.js";

function AccountMenu() {
  const { user, logout } = useAuth();
  const location = useLocation();
  if (user === undefined) return null;
  if (!user) {
    if (location.pathname === "/login" || location.pathname === "/signup") return null;
    const next = encodeURIComponent(location.pathname + location.search);
    return (
      <nav className="account">
        <Link to={`/login?next=${next}`}>Sign in</Link>
        <Link to={`/signup?next=${next}`}>
          <button>Sign up</button>
        </Link>
      </nav>
    );
  }
  return (
    <nav className="account">
      <span title={user.display_name}>
        Signed in as <strong>{user.username}</strong>
      </span>
      <button onClick={logout}>Sign out</button>
    </nav>
  );
}

function Header() {
  const repoName = useRepoHeaderName();
  return (
    <header className="topbar">
      <h1>
        <Link to="/" className="brand">
          Git Law
        </Link>
        {repoName && (
          <>
            <span className="breadcrumb-sep">/</span>
            <span className="breadcrumb-repo">{repoName}</span>
          </>
        )}
      </h1>
      <AccountMenu />
    </header>
  );
}

function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
      <RepoHeaderProvider>
        <Header />
        <div className="container">
          <Routes>
            <Route path="/" element={<RepoListPage />} />
            <Route path="/login" element={<LoginPage mode="login" />} />
            <Route path="/signup" element={<LoginPage mode="signup" />} />
            <Route path="/repos/:repoId" element={<RepoDetailPage />} />
            <Route path="/repos/:repoId/blob" element={<BlobPage />} />
            <Route path="/repos/:repoId/local" element={<LocalFilePage />} />
            <Route path="/repos/:repoId/prs/:prId" element={<PrDetailPage />} />
          </Routes>
        </div>
      </RepoHeaderProvider>
      </AuthProvider>
    </BrowserRouter>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
