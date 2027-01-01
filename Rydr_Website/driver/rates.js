(() => {
  const card = document.querySelector("#rate-card");
  const demo = card.querySelector(".rate-demo");
  const fields = Array.from(demo.querySelectorAll(".rate-row"));
  const trips = Array.from(demo.querySelectorAll("[data-miles]"));
  const screen = card.querySelector(".rate-values");
  const amounts = screen.querySelectorAll("text");
  const total = demo.querySelector(".rate-total output");
  const share = demo.querySelector(".rate-share output");
  const initial = fields.map(row => Math.round(Number(row.querySelector("strong").textContent.slice(1))*100));
  let rates = initial.slice();
  let trip = trips[0];
  const money = cents => "$" + (cents/100).toFixed(2);
  const motion = matchMedia("(prefers-reduced-motion: no-preference)");
  function update() {
    const [minimum, mile, minute] = rates;
    const subtotal = Math.max(minimum,mile*Number(trip.dataset.miles)+minute*Number(trip.dataset.minutes));
    total.value = money(subtotal);
    share.value = money(Math.round(subtotal * 90 / 100));
    if (motion.matches && share.animate) share.animate([{transform:"scale(.9)",opacity:.6},{transform:"scale(1)",opacity:1}],{duration:240});
    fields.forEach((row,i)=>{
      const amount = money(rates[i]);
      row.querySelector("strong").textContent = amount;
      const value = amounts[i];
      if (value.textContent !== amount.slice(1)) {
        value.textContent = amount.slice(1);
        value.style.fontSize = Math.min(64, 360 / value.textContent.length) + "px";
        if (motion.matches && value.animate && screen.classList.contains("ready")) {
          value.animate([{fill:"#e2113a"},{fill:"#000"}],{duration:550});
        }
      }
      row.querySelector("[data-step='-5']").disabled = rates[i]<5;
    });
    trips.forEach(button=>button.setAttribute("aria-pressed",String(button===trip)));
  }
  fields.forEach((row,i)=>row.querySelectorAll("button").forEach(button=>{
    button.addEventListener("click",()=>{
      rates[i]+=Number(button.dataset.step);
      update();
    });
  }));
  trips.forEach(button=>button.addEventListener("click",()=>{trip=button;update();}));
  demo.querySelector("[data-reset]").addEventListener("click",()=>{
    rates=initial.slice();trip=trips[0];update();
  });
  update();
  screen.classList.add("ready");
  demo.hidden=false;
  if ("IntersectionObserver" in window){
    const observer=new IntersectionObserver(([entry])=>{
      if(entry.isIntersecting){card.classList.add("rate-enter");observer.disconnect();}
    },{threshold:.18});
    observer.observe(demo);
    const phone = card.querySelector(".rate-phone");
    const reveal = new IntersectionObserver(([entry])=>{
      if(entry.isIntersecting){phone.classList.add("rate-visible");reveal.disconnect();}
    },{threshold:.2});
    reveal.observe(phone);
  }
})();
