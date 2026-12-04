// The Firebase client options the Android app initialises with, read from the google-services.json
// the user downloads from the Firebase console (the app has no google-services Gradle plugin).
import { arr, obj, str } from "./json";

/** The Android app's application id, as registered in the Firebase project. */
export const ANDROID_PACKAGE = "io.github.materemias.ternawui";

export type FirebaseOptions = { projectId: string; appId: string; apiKey: string; senderId: string };

/** The options for `pkg`'s client in google-services.json; null without that client or a complete set. */
export function firebaseOptions(raw: unknown, pkg = ANDROID_PACKAGE): FirebaseOptions | null {
  const project = obj(obj(raw).project_info);
  const client = arr(obj(raw).client)
    .map(obj)
    .find((c) => str(obj(obj(c.client_info).android_client_info).package_name) === pkg);
  if (!client) return null;
  const options = {
    projectId: str(project.project_id),
    appId: str(obj(client.client_info).mobilesdk_app_id),
    apiKey: str(obj(arr(client.api_key)[0]).current_key),
    senderId: str(project.project_number),
  };
  return Object.values(options).every(Boolean) ? options : null;
}
