declare module "virtual:nuxt-ui-icons" {
  export function init(
    add: (name: string, data: import("@iconify/vue").IconifyIcon) => boolean,
  ): void;
}
