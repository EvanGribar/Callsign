"use client";
import { fail } from "../actions";
export default function P() {
  return (
    <form action={fail}>
      <button id="go">go</button>
    </form>
  );
}
