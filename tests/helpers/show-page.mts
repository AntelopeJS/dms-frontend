import { createInertiaApp } from "@inertiajs/vue3";
import { renderToString } from "@vue/server-renderer";
import { createSSRApp, type DefineComponent, defineComponent, h } from "vue";
import { inertiaPage } from "./inertia-page";

const Page: DefineComponent = defineComponent({
  setup: () => () => h("p", "page"),
});

/**
 * Makes `url` Inertia's page: Inertia keeps it in one module-level ref, which
 * a render writes as it starts, and which `usePage()` reads.
 */
export async function showPage(url: string): Promise<void> {
  await createInertiaApp({
    page: inertiaPage(url),
    render: renderToString,
    resolve: () => Page,
    setup: ({ App, props }) => createSSRApp({ render: () => h(App, props) }),
  });
}
