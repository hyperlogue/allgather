import { useState } from "react";
import { Passkeys } from "./passkeys.tsx";
import { setTheme, useTheme } from "./theme.ts";

export function SettingsView() {
  const theme = useTheme();
  const [error, setError] = useState("");
  return (
    <div className="page settings">
      <header className="page-header">
        <div>
          <h1>Settings</h1>
          <p>Preferences for this browser and the passkeys that can sign in to this server.</p>
        </div>
      </header>
      <section className="page-section" aria-labelledby="appearance-title">
        <div className="section-head">
          <div>
            <h2 id="appearance-title">Appearance</h2>
            <p>Choose light or dark mode for this browser.</p>
          </div>
        </div>
        <fieldset className="appearance">
          <legend className="sr-only">Theme</legend>
          <div className="theme-options">
            {(["light", "dark"] as const).map((mode) => (
              <label key={mode} className="theme-option">
                <span className="theme-preview" data-theme={mode} aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
                <span className="theme-label">
                  <input
                    type="radio"
                    name="theme"
                    value={mode}
                    checked={theme === mode}
                    onChange={() =>
                      setError(
                        setTheme(mode)
                          ? ""
                          : "Your browser could not save this preference. It will apply until you reload.",
                      )
                    }
                  />
                  {mode === "light" ? "Light" : "Dark"}
                </span>
              </label>
            ))}
          </div>
          <p className="muted small" role="status">
            {error}
          </p>
        </fieldset>
      </section>
      <Passkeys />
    </div>
  );
}
