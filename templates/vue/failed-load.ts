import UEmpty from "@nuxt/ui/components/Empty.vue";
import { defineComponent, h } from "vue";
import { useI18n } from "vue-i18n";
import { networkErrorMessage } from "./network-error";

/**
 * What stands for a page whose files could not be loaded. It is part of the
 * entry, since a module's error page is often one more file to load. The address
 * is the page's own by then, so a reload is the retry: it also fetches again
 * what the browser or Vue remembers as failed.
 */
export const DmsFailedLoad = defineComponent({
  name: "DmsFailedLoad",
  setup() {
    const i18n = useI18n();
    return () =>
      h(UEmpty, {
        role: "alert",
        style: { minHeight: "100svh" },
        as: { title: "h1" },
        variant: "naked",
        size: "lg",
        title: networkErrorMessage(i18n, "pageTitle"),
        description: networkErrorMessage(i18n, "pageDescription"),
        actions: [
          {
            label: networkErrorMessage(i18n, "retry"),
            onClick: () => location.reload(),
          },
        ],
      });
  },
});
