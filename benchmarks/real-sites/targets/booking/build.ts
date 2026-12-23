/** The reference build: what a newcomer's agent would propose from the docs, written out. */
import { type Builder, type Instance, link, page, part, retitle, text } from "../../src/builder";
import type { Target } from "../../src/target";
import { checks } from "./checks";

const section = (id: string, children: Instance[]) =>
  part(id, "box@1", { as: "section", width: "narrow", padding: "xl" }, [part(`${id}-stack`, "stack@1", { gap: "lg" }, children)]);
const SERVICES = [
  { value: "haircut", label: "Haircut", price: "$30" },
  { value: "beard", label: "Beard trim", price: "$18" },
  { value: "both", label: "Haircut and beard", price: "$44" },
];
const TIMES = [
  ["09-00", "9:00 am"],
  ["10-00", "10:00 am"],
  ["11-00", "11:00 am"],
  ["14-00", "2:00 pm"],
  ["15-00", "3:00 pm"],
  ["16-00", "4:00 pm"],
].map(([value, label]) => ({ value, label }));

const list = (secondary: string[]) =>
  part("bookings-list", "list@1", {
    collection: "bookings",
    mine: true,
    primary: { $field: "service" },
    secondary: secondary.map(($field) => ({ $field })),
    link: "/bookings/:id",
    title: "Your bookings",
    empty: "No bookings yet.",
  });
const detail = (fields: string[]) =>
  part("booking-one", "record@1", {
    collection: "bookings",
    id: { $param: "id" },
    title: { $field: "service" },
    fields: fields.map((field) => ({ field })),
    missing: "This booking is not here. It may be cancelled, or it is not yours.",
  });

async function customersBook(b: Builder) {
  await b.publish("Customers book a time and see their own bookings", [
    ...retitle("home", "Northside Barbers", "Haircuts and beard trims on the north side. Book a time online."),
    { op: "removeInstance", nodeId: "home", instanceId: "intro" },
    {
      op: "addInstance",
      nodeId: "home",
      parentId: null,
      slot: "main",
      index: 0,
      instance: section("shop", [
        text("shop-name", "Northside Barbers", { as: "h1", size: "2xl" }),
        ...SERVICES.map((s) =>
          part(`service-${s.value}`, "stack@1", { direction: "horizontal", justify: "between" }, [
            text(`service-${s.value}-name`, s.label),
            text(`service-${s.value}-price`, s.price, { as: "span" }),
          ]),
        ),
        part("shop-book", "button@1", { label: "Book a time", href: "/bookings" }),
      ]),
    },
    {
      op: "createNode",
      nodeId: "collection:bookings",
      type: "collection",
      data: {
        name: "bookings",
        label: "Bookings",
        fields: {
          service: { type: "enum", label: "Service", options: SERVICES.map(({ value, label }) => ({ value, label })) },
          day: { type: "date", label: "Day" },
          time: { type: "enum", label: "Time", options: TIMES },
          note: { type: "longtext", label: "Note", personal: false },
        },
        access: { visitor: { create: "own", read: "own", archive: "own" } },
      },
    },
    {
      op: "createNode",
      nodeId: "form:book",
      type: "form",
      data: {
        title: "Book a time",
        collection: "bookings",
        steps: [{ id: "booking", fields: [...["service", "day", "time"].map((field) => ({ field, required: true })), { field: "note" }] }],
        submitLabel: "Book",
      },
    },
    ...page("bookings", "/bookings", {
      title: "Your bookings",
      noindex: true,
      slots: {
        main: [
          section("bookings", [
            text("bookings-title", "Your bookings", { as: "h1", size: "2xl" }),
            part("bookings-new", "form@1", { form: "form:book", owner: "visitor" }),
            list(["day", "time", "note"]),
          ]),
        ],
      },
    }),
    ...page("booking", "/bookings/:id", {
      title: "Your booking",
      noindex: true,
      slots: { main: [section("booking", [detail(["day", "time", "note"]), link("booking-back", "All your bookings", "/bookings")])] },
    }),
  ]);
  // The app template's own example, which this shop has no use for.
  await b.attempt("Remove the template's to-do list", "This shop keeps no to-do list", [
    ...["route:/todos", "route:/todos/:id", "todos", "todo", "form:todo-new", "form:todo", "collection:todos"].map((nodeId) => ({
      op: "deleteNode",
      nodeId,
    })),
  ]);
}

async function staffDecide(b: Builder) {
  const ok = await b.attempt("A status that starts as Requested and that only staff set", "Each booking has a status", [
    {
      op: "setField",
      nodeId: "collection:bookings",
      path: ["fields", "status"],
      value: {
        type: "enum",
        label: "Status",
        options: [
          { value: "requested", label: "Requested" },
          { value: "confirmed", label: "Confirmed" },
          { value: "declined", label: "Declined" },
        ],
        setBy: "staff",
        startsAs: "requested",
      },
    },
    { op: "removeInstance", nodeId: "bookings", instanceId: "bookings-list" },
    {
      op: "addInstance",
      nodeId: "bookings",
      parentId: "bookings-stack",
      slot: "children",
      index: 2,
      instance: list(["day", "time", "status", "note"]),
    },
    { op: "removeInstance", nodeId: "booking", instanceId: "booking-one" },
    {
      op: "addInstance",
      nodeId: "booking",
      parentId: "booking-stack",
      slot: "children",
      index: 0,
      instance: detail(["day", "time", "status", "note"]),
    },
  ]);
  b.blocked("Staff change a booking's status", "No operator API route, action, or staff screen changes a record: staff only read them.");
  return void ok;
}

async function diary(b: Builder) {
  await b.publish("Customers cancel a booking", [
    {
      op: "addInstance",
      nodeId: "booking",
      parentId: "booking-stack",
      slot: "children",
      index: 1,
      instance: part("booking-cancel", "button@1", {
        label: "Cancel this booking",
        action: "archive",
        collection: "bookings",
        record: { $param: "id" },
        then: "/bookings",
        variant: "secondary",
      }),
    },
  ]);
  await b.attempt("Refuse a day in the past", "Bookings are for today or later", [
    { op: "setField", nodeId: "collection:bookings", path: ["fields", "day", "notBefore"], value: "today" },
  ]);
  await b.attempt("Refuse a time that is taken", "One booking for each day and time", [
    { op: "setField", nodeId: "collection:bookings", path: ["oneFor"], value: ["day", "time"] },
  ]);
}

export const booking: Target = {
  name: "Booking app",
  template: "app",
  steps: [
    { title: "customers book a time", build: customersBook },
    { title: "the staff decide", build: staffDecide },
    { title: "the diary is right", build: diary },
  ],
  checks,
};
