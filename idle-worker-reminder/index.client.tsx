import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";
import { z } from "zod";
import { reminderBody } from "./shared/render.ts";

const ReminderSchema = z.object({ text: z.string(), at: z.string() });

function ReminderRow(props: PluginTimelineItemProps<z.output<typeof ReminderSchema>>) {
  const body = reminderBody(props);
  if (body === null) return null;
  return (
    <View style={{ paddingVertical: 6 }}>
      <Text style={{ color: props.theme.colors.foregroundMuted }}>{body}</Text>
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  client.addTimelineRenderer({
    kind: "idle-worker-reminder",
    version: 1,
    schema: ReminderSchema,
    Component: ReminderRow,
  });
  return () => {};
}
