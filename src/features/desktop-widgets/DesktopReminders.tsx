import { useMemo, useState, type ContextType } from "react";
import { t } from "../../i18n";
import type { Task } from "../todos/model";
import { TodoCommands, TodosView } from "../todos/TodosView";
import { requestDesktopWidgetAction, type WidgetAction } from "./bridge";

export default function DesktopReminders({ title, sample, paused }: { title: string; sample?: Task[]; paused?: boolean }) {
  const [failed, setFailed] = useState(false);
  const commands = useMemo<ContextType<typeof TodoCommands>>(() => {
    const send = async (action: WidgetAction) => {
      setFailed(false);
      try {
        await requestDesktopWidgetAction(action);
        return true;
      } catch {
        setFailed(true);
        return false;
      }
    };
    return {
      move: (id, project) => send({ kind: "moveTodo", id, project }),
      add: (value, due, project, color, starred) => send({ kind: "addTodo", value, project, due, color, starred }),
      patch(id, change) {
        if (change.text !== undefined) void send({ kind: "renameTodo", id, value: change.text });
        if (change.starred !== undefined) void send({ kind: "starTodo", id, starred: change.starred });
        if (change.color !== undefined) void send({ kind: "colorTodo", id, color: change.color });
      },
      toggleDone: (id, done) => send({ kind: "toggleTodo", id, done }),
      remove: (id) => send({ kind: "removeTodo", id }),
      setDue: (id, due) => send({ kind: "scheduleTodo", id, due }),
      snooze: (id) => send({ kind: "snoozeTodo", id }),
      clearDone: (project) => send({ kind: "clearDone", project }),
      addProject: (value) => send({ kind: "addProject", value }),
      renameProject: (project, value) => send({ kind: "renameProject", project, value }),
      removeProject: (project) => send({ kind: "removeProject", project }),
      setActive: (project) => send({ kind: "selectProject", project }),
    };
  }, []);
  return (
    <TodoCommands.Provider value={commands}>
      <TodosView desktopTitle={title} sample={sample} paused={paused}
        onOpen={() => void requestDesktopWidgetAction({ kind: "openTool", tool: "todos" }).catch(() => setFailed(true))} />
      {failed && <span className="desktop-reminders__error text-caption text-red" role="status">{t("Nicht gespeichert")}</span>}
    </TodoCommands.Provider>
  );
}
