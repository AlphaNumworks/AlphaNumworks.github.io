// Home page behaviour: show the header once the visitor scrolls past the top
// of the hero, and fade sections in as they enter the viewport.

const header = document.getElementById('site-header')
const updateHeader = () => {
  header.classList.toggle('is-visible', window.scrollY > window.innerHeight * 0.25)
}
updateHeader()
window.addEventListener('scroll', updateHeader, { passive: true })
window.addEventListener('resize', updateHeader)

const observer = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        entry.target.classList.add('is-visible')
        observer.unobserve(entry.target)
      }
    }
  },
  { threshold: 0.15 },
)
for (const element of document.querySelectorAll('.reveal')) observer.observe(element)

// Feature table: clicking a feature name unfolds its detailed description.
for (const button of document.querySelectorAll('.feature-toggle')) {
  button.addEventListener('click', () => {
    const details = document.getElementById(button.getAttribute('aria-controls'))
    const open = button.getAttribute('aria-expanded') !== 'true'
    button.setAttribute('aria-expanded', String(open))
    details.classList.toggle('is-open', open)
  })
}
