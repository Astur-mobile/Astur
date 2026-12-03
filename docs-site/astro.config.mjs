import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';

const repository = process.env.GITHUB_REPOSITORY ?? 'Astur-mobile/Astur';
const repositoryName = repository.split('/')[1] ?? '';
const repositoryUrl = process.env.DOCS_REPOSITORY_URL ?? `https://github.com/${repository}`;
const isOrgPagesRepository = repositoryName.toLowerCase() === 'astur-mobile.github.io';
const base = process.env.DOCS_BASE ?? (process.env.GITHUB_ACTIONS && !isOrgPagesRepository
  ? `/${repositoryName}`
  : '/');
const site = process.env.DOCS_SITE ?? 'https://astur-mobile.github.io';
// The card link previews show (rendered by scripts/render-social.mjs).
const socialImage = new URL(`${base.replace(/\/?$/, '/')}brand/social.png`, site).href;

export default defineConfig({
  site,
  base,
  // Starlight forced this until 0.43. Our CSS was written against the low
  // specificity of :where() selectors, so it is kept.
  scopedStyleStrategy: 'where',
  integrations: [
    starlight({
      title: {
        en: 'Astur',
        ar: 'Astur'
      },
      description: 'Device-native mobile automation with Playwright ergonomics.',
      // English stays at the site root so every existing URL keeps working;
      // Arabic is added underneath at /ar/. Starlight falls back to the root
      // locale for any page not translated yet, so a partial translation ships
      // as a working site rather than a set of dead links.
      defaultLocale: 'root',
      locales: {
        root: { label: 'English', lang: 'en' },
        ar: { label: 'العربية', lang: 'ar', dir: 'rtl' },
        es: { label: 'Español', lang: 'es' }
      },
      logo: {
        dark: '../packages/cli/assets/brand/astur-logo-dark.png',
        light: '../packages/cli/assets/brand/astur-logo-light.png',
        alt: 'Astur',
        replacesTitle: true
      },
      favicon: '/favicon.svg',
      editLink: {
        baseUrl: `${repositoryUrl}/edit/main/docs`
      },
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/Astur-mobile'
        }
      ],
      head: [
        { tag: 'meta', attrs: { property: 'og:image', content: socialImage } },
        { tag: 'meta', attrs: { property: 'og:image:width', content: '1280' } },
        { tag: 'meta', attrs: { property: 'og:image:height', content: '640' } },
        { tag: 'meta', attrs: { property: 'og:image:alt', content: 'Astur: mobile apps, Playwright API. Open-source mobile test automation for Android and iOS.' } },
        { tag: 'meta', attrs: { name: 'twitter:image', content: socialImage } },
        // Outfit is the display face of the landing page; its geometric shapes
        // match the Astur wordmark.
        { tag: 'link', attrs: { rel: 'preconnect', href: 'https://fonts.googleapis.com' } },
        { tag: 'link', attrs: { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: true } },
        {
          tag: 'link',
          attrs: {
            rel: 'stylesheet',
            href: 'https://fonts.googleapis.com/css2?family=Mona+Sans:wght@400..700&family=Outfit:wght@400;500;600;700&display=swap'
          }
        },
        {
          // Google Search Console site verification (URL-prefix property:
          // https://astur-mobile.github.io/Astur/).
          tag: 'meta',
          attrs: {
            name: 'google-site-verification',
            content: 'xDL9eh0Yh1N4JPlASZFae51ssZwswCoXpx5MqOeVgSE'
          }
        },
        {
          tag: 'script',
          content: "try{if(!localStorage.getItem('starlight-theme'))localStorage.setItem('starlight-theme','light')}catch{}"
        },
        {
          // On the homepage the site title links to itself, which is a no-op.
          // Repoint it to Getting Started so the header "Docs" enters the docs.
          tag: 'script',
          content: "addEventListener('DOMContentLoaded',function(){var a=document.querySelector('a.site-title');if(!a)return;var home=a.getAttribute('href')||'/';if(home.slice(-1)!=='/')home+='/';var here=location.pathname;if(here.slice(-1)!=='/')here+='/';if(here===home){a.setAttribute('href',home+'getting-started/');a.removeAttribute('aria-current');}});"
        }
      ],
      customCss: ['./src/styles/astur.css'],
      components: {
        Footer: './src/components/Footer.astro',
        SocialIcons: './src/components/SocialIcons.astro'
      },
      sidebar: [
        {
          label: 'Start',
          translations: { ar: 'البداية', es: 'Inicio' },
          items: [
            { label: 'Overview', translations: { ar: 'نظرة عامة', es: 'Visión general' }, slug: 'index' },
            { label: 'Why Astur', translations: { ar: 'لماذا Astur', es: 'Por qué Astur' }, slug: 'why-astur' },
            { label: 'Getting Started', translations: { ar: 'البدء السريع', es: 'Primeros pasos' }, slug: 'getting-started' },
            { label: 'Inspector And Codegen', translations: { ar: 'الـ Inspector وتوليد الكود', es: 'Inspector y codegen' }, slug: 'inspector' },
            { label: 'Demo App', translations: { ar: 'التطبيق التجريبي', es: 'App de demostración' }, slug: 'demo-app' }
          ]
        },
        {
          label: 'Guides',
          translations: { ar: 'الأدلة', es: 'Guías' },
          items: [
            { label: 'Prerequisites', translations: { ar: 'المتطلبات', es: 'Requisitos previos' }, slug: 'prerequisites' },
            { label: 'Android', translations: { ar: 'Android', es: 'Android' }, slug: 'android' },
            { label: 'iOS', translations: { ar: 'iOS', es: 'iOS' }, slug: 'ios' },
            { label: 'Flutter & React Native', translations: { ar: 'Flutter و React Native', es: 'Flutter y React Native' }, slug: 'frameworks' },
            { label: 'Network Observation', translations: { ar: 'مراقبة الشبكة', es: 'Observación de red' }, slug: 'network' },
            { label: 'Visual Comparison', translations: { ar: 'المقارنة البصرية', es: 'Comparación visual' }, slug: 'visual-comparison' },
            { label: 'Locators', translations: { ar: 'المُحدِّدات', es: 'Localizadores' }, slug: 'locators' },
            { label: 'Mobile Web', translations: { ar: 'الويب على الجوال', es: 'Web móvil' }, slug: 'mobile-web' },
            { label: 'Configuration', translations: { ar: 'الإعدادات', es: 'Configuración' }, slug: 'configuration' },
            { label: 'Troubleshooting', translations: { ar: 'حل المشكلات', es: 'Resolución de problemas' }, slug: 'troubleshooting' }
          ]
        },
        {
          label: 'Reference',
          translations: { ar: 'المرجع', es: 'Referencia' },
          items: [
            { label: 'CLI', translations: { ar: 'واجهة الأوامر CLI', es: 'CLI' }, slug: 'cli' },
            { label: 'Architecture', translations: { ar: 'البنية', es: 'Arquitectura' }, slug: 'architecture' },
            { label: 'Platform Limits', translations: { ar: 'حدود المنصات', es: 'Límites de plataforma' }, slug: 'platform-limits' },
            { label: 'Release Notes', translations: { ar: 'ملاحظات الإصدار', es: 'Notas de versión' }, slug: 'release-notes' },
            { label: 'Roadmap', translations: { ar: 'خارطة الطريق', es: 'Hoja de ruta' }, slug: 'roadmap' }
          ]
        }
      ]
    })
  ]
});
