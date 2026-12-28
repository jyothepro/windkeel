import { SecretForm } from "../../../components/automation-controls.tsx";
import { ConfirmAction } from "../../../components/confirm-action.tsx";
import { ingressUrl, listRepositoryConnections } from "../../../lib/api.ts";
import { time } from "../../../lib/format.ts";
import type { OrganizationView } from "../../../lib/types.ts";
import { connectHostedRepository, disconnectHostedRepository } from "./actions.ts";

const PROVIDER_NAME = { gitlab: "GitLab", bitbucket: "Bitbucket" } as const;

const TOKENS = [
  { name: "apiToken", label: "API token", hint: "Opens pull requests, comments and sets statuses." },
  { name: "pushToken", label: "Push token", hint: "Pushes the run's branch, and nothing else." },
  { name: "readToken", label: "Read token", hint: "Clones the repository. It must not be able to push, because the verifier uses it." },
] as const;

export async function HostedRepositories({ org }: { org: OrganizationView }) {
  const connections = await listRepositoryConnections(org.id);
  const base = ingressUrl() ?? "https://your-ingress.example.com";
  return (
    <section className="console-section">
      <h2>GitLab and Bitbucket</h2>
      {connections.length ? (
        <ul className="console-list">
          {connections.map((c) => (
            <li key={c.id} className="console-list__static">
              <span className="console-list__main">
                <span className="console-list__title">{c.fullName}</span>
                <span className="console-meta">
                  {PROVIDER_NAME[c.provider]} · tokens ending {c.last4.api}, {c.last4.push} and {c.last4.read} · updated {time(c.updatedAt)}
                </span>
                <span className="console-meta">
                  Webhook URL: <span className="oq-mono">{`${base}${c.webhookPath}`}</span>
                </span>
              </span>
              <ConfirmAction
                label="Disconnect"
                question={`Disconnect ${c.fullName}?`}
                consequence="Its tokens are deleted and access to it is removed. Runs still going there can no longer push or open a pull request."
                confirmLabel="Disconnect"
                run={disconnectHostedRepository.bind(null, c.id)}
              />
            </li>
          ))}
        </ul>
      ) : null}
      <SecretForm
        action={connectHostedRepository}
        submitLabel="Connect repository"
        secretTitle="Webhook secret"
        secretHint={
          <p className="oq-field__hint">
            Add a webhook to the repository with the URL listed here and this secret. Connecting the repository again shows the same secret.
          </p>
        }
      >
        <div className="oq-field">
          <label className="oq-field__label" htmlFor="hosted-url">
            Repository address
          </label>
          <input id="hosted-url" name="url" type="url" required className="oq-input" placeholder="https://gitlab.com/group/project" />
          <span className="oq-field__hint">Connecting a repository again replaces its tokens.</span>
        </div>
        {TOKENS.map((t) => (
          <div key={t.name} className="oq-field">
            <label className="oq-field__label" htmlFor={`hosted-${t.name}`}>
              {t.label}
            </label>
            <input id={`hosted-${t.name}`} name={t.name} type="password" required autoComplete="off" className="oq-input" />
            <span className="oq-field__hint">{t.hint}</span>
          </div>
        ))}
        <label className="console-choice__item">
          <input type="checkbox" name="intake" />
          <span>
            <span className="console-choice__label">Take intake</span>
            <span className="console-choice__detail">GitLab issues labelled windkeel start work in {org.name}. Bitbucket has no issues to label.</span>
          </span>
        </label>
      </SecretForm>
    </section>
  );
}
