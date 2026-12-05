/** @type {import('tailwindcss').Config} */
export default {
  content: ['./src/**/*.{astro,html,js,jsx,md,mdx,svelte,ts,tsx,vue}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        navy: {
          950: '#06090f',
          900: '#0a0f1a',
          850: '#0d1420',
          800: '#111a2c',
          700: '#182338',
          600: '#22304a',
          500: '#2f4063',
        },
        slate: {
          925: '#0c1118',
        },
        accent: {
          cyan: '#22d3ee',
          blue: '#3b82f6',
          emerald: '#34d399',
        },
      },
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      },
      boxShadow: {
        panel: '0 4px 24px -4px rgba(0,0,0,0.5)',
        glow: '0 0 0 1px rgba(34,211,238,0.15), 0 0 24px -4px rgba(34,211,238,0.25)',
      },
    },
  },
  plugins: [],
};
