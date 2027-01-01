import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { api, type AppNotification } from "../api";
import { Button, Empty, ErrorBox, PageHeader, Spinner, Time } from "../components/ui";
import { useNotifications } from "../queries";

const did = (n: AppNotification) =>
  n.kind === "mention" ? "mentioned you on" : n.kind === "comment" ? "commented on" : n.kind === "version" ? `saved v${n.version} of` : "added";

const link = (n: AppNotification) =>
  `/p/${n.document.project}/d/${n.document.slug}${n.kind === "comment" || n.kind === "mention" ? "?tab=comments" : ""}`;

/** What the person was told: comments naming them, and news of what they watch. */
export function NotificationsPage() {
  const qc = useQueryClient();
  const list = useNotifications();
  const read = useMutation({
    mutationFn: (ids?: string[]) => api.post("/notifications/read", { ids }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["notifications"] }),
  });
  return (
    <div className="page page-narrow">
      <PageHeader
        title="Notifications"
        actions={
          !!list.data?.unread && (
            <Button onClick={() => read.mutate(undefined)} busy={read.isPending}>
              Mark all read
            </Button>
          )
        }
      />
      <ErrorBox error={list.error ?? read.error} />
      {list.isPending && <Spinner />}
      {list.data && !list.data.notifications.length && (
        <Empty title="Nothing yet">
          <p>
            Choose <strong>Watch</strong> on a project or a document to hear about new versions and comments. You are also told when someone writes
            @ and your name in a comment.
          </p>
        </Empty>
      )}
      {!!list.data?.notifications.length && (
        <ul className="notifications card">
          {list.data.notifications.map((n) => (
            <li key={n.id} className={n.read ? "notification" : "notification notification-unread"}>
              <Link to={link(n)} className="notification-link" onClick={() => !n.read && read.mutate([n.id])}>
                <span>
                  {!n.read && <span className="sr-only">Unread: </span>}
                  <strong>{n.by}</strong> {did(n)} <strong>{n.document.title}</strong>
                </span>
                {n.excerpt && <span className="notification-excerpt">{n.excerpt}</span>}
                <span className="muted small">
                  <Time iso={n.createdAt} /> · {n.document.project}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
