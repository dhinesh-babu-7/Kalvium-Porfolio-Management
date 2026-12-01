import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";
import "./StyledSelect.css";

const StyledSelect = ({ label, value, options, onChange, disabled = false }) => {
  const [isOpen, setIsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [menuPosition, setMenuPosition] = useState(null);
  const containerRef = useRef(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const listboxId = useId();
  const selectedIndex = options.findIndex((option) => option.value === value);
  const selectedOption = options[selectedIndex];

  useLayoutEffect(() => {
    if (!isOpen || !triggerRef.current) return undefined;

    const updateMenuPosition = () => {
      const rect = triggerRef.current.getBoundingClientRect();
      const viewportPadding = 8;
      const menuGap = 6;
      const width = Math.min(
        Math.max(rect.width, 240),
        window.innerWidth - viewportPadding * 2,
      );
      const left = Math.max(
        viewportPadding,
        Math.min(rect.left, window.innerWidth - width - viewportPadding),
      );
      const spaceBelow = window.innerHeight - rect.bottom - viewportPadding - menuGap;
      const spaceAbove = rect.top - viewportPadding - menuGap;
      const openAbove = spaceBelow < 220 && spaceAbove > spaceBelow;
      const maxHeight = Math.max(
        96,
        Math.min(320, openAbove ? spaceAbove : spaceBelow),
      );
      const menuHeight = Math.min(maxHeight, options.length * 40 + 14);
      const top = openAbove
        ? Math.max(viewportPadding, rect.top - menuHeight - menuGap)
        : Math.min(
            rect.bottom + menuGap,
            window.innerHeight - maxHeight - viewportPadding,
          );

      setMenuPosition({ left, top, width, maxHeight });
    };

    updateMenuPosition();
    window.addEventListener("resize", updateMenuPosition);
    window.addEventListener("scroll", updateMenuPosition, true);

    return () => {
      window.removeEventListener("resize", updateMenuPosition);
      window.removeEventListener("scroll", updateMenuPosition, true);
    };
  }, [isOpen, options.length]);

  useEffect(() => {
    if (!isOpen) return undefined;

    const closeOnOutsideClick = (event) => {
      if (
        !containerRef.current?.contains(event.target) &&
        !menuRef.current?.contains(event.target)
      ) {
        setIsOpen(false);
      }
    };

    document.addEventListener("pointerdown", closeOnOutsideClick);
    return () => document.removeEventListener("pointerdown", closeOnOutsideClick);
  }, [isOpen]);

  const openMenu = (index = selectedIndex) => {
    setActiveIndex(Math.max(0, index));
    setIsOpen(true);
  };

  const selectOption = (option) => {
    onChange(option.value);
    setIsOpen(false);
    triggerRef.current?.focus();
  };

  const handleKeyDown = (event) => {
    if (disabled || options.length === 0) return;

    const currentIndex = activeIndex ?? Math.max(0, selectedIndex);

    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        if (!isOpen) {
          openMenu();
        } else {
          setActiveIndex(Math.min(currentIndex + 1, options.length - 1));
        }
        break;
      case "ArrowUp":
        event.preventDefault();
        if (!isOpen) {
          openMenu();
        } else {
          setActiveIndex(Math.max(currentIndex - 1, 0));
        }
        break;
      case "Home":
        event.preventDefault();
        setActiveIndex(0);
        setIsOpen(true);
        break;
      case "End":
        event.preventDefault();
        setActiveIndex(options.length - 1);
        setIsOpen(true);
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        if (isOpen) {
          selectOption(options[currentIndex]);
        } else {
          openMenu();
        }
        break;
      case "Escape":
        if (isOpen) {
          event.preventDefault();
          setIsOpen(false);
        }
        break;
      case "Tab":
        setIsOpen(false);
        break;
      default:
        break;
    }
  };

  return (
    <div
      className="styled-select"
      ref={containerRef}
      onKeyDown={handleKeyDown}
    >
      <button
        type="button"
        className="styled-select-trigger"
        ref={triggerRef}
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        aria-activedescendant={isOpen ? `${listboxId}-option-${activeIndex}` : undefined}
        disabled={disabled}
        onClick={() => (isOpen ? setIsOpen(false) : openMenu())}
      >
        <span className="styled-select-value">
          {selectedOption?.label ?? "Select an option"}
        </span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>

      {isOpen &&
        menuPosition &&
        createPortal(
          <div
            id={listboxId}
            className="styled-select-menu"
            role="listbox"
            aria-label={label}
            ref={menuRef}
            style={{
              left: menuPosition.left,
              top: menuPosition.top,
              width: menuPosition.width,
              maxHeight: menuPosition.maxHeight,
            }}
          >
            {options.map((option, index) => (
              <button
                type="button"
                id={`${listboxId}-option-${index}`}
                className={[
                  "styled-select-option",
                  index === activeIndex ? "is-active" : "",
                  option.value === value ? "is-selected" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
                key={option.value}
                role="option"
                aria-selected={option.value === value}
                tabIndex={-1}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => selectOption(option)}
              >
                <span>{option.label}</span>
                {option.value === value && (
                  <Check size={16} aria-hidden="true" />
                )}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
};

export default StyledSelect;
